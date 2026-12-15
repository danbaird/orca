// Closing a bot's chat from the CLI and the quiet-chat sweep. Both go through `closeReplacedBotChat`,
// the close a replaced Home Chat gets, so a closed chat is stopped, its Runs retired and its history kept.
import { BOT_ITEM_OPEN_STATUSES } from '../../shared/bots/bot-items'
import {
  botChatCloseRefusal,
  NO_BOT_CHAT_HOLDS,
  type BotChatHolds,
  isQuietBotChat,
  type BotChatCloseRefusal
} from '../../shared/bots/bot-chat-quiet-close'
import { isOrcaSessionId } from '../../shared/agent-session/identity/orca-session-address'
import { chatIsGoing } from '../../shared/bots/bot-chat-tree'
import type { Bot } from '../../shared/bot-types'
import { createCanonicalOrcaSessionResolver } from '../runtime/orchestration/addressing/session-lineage/canonical-orca-session-id'
import { readAgentSessionRecordStore } from '../runtime/orchestration/addressing/session-lineage/structured-session-lineage'
import { readSharedBotChatTreeParts } from './bot-chat-tree-host'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { readBotChats } from '../runtime/rpc/methods/bots-chats'
import { closeReplacedBotChat } from './bot-chat-replacement'

/** Closes at most this many chats per bot per sweep, so a first sweep never closes a backlog at once. */
const SWEEP_CLOSES_PER_BOT = 50
const SWEEP_EVERY_MS = 15 * 60 * 1000

async function chatHasOpenItem(
  runtime: Pick<OrcaRuntimeService, 'botItems'>,
  botId: string,
  chatId: string
): Promise<boolean> {
  const page = await runtime.botItems.store().list({
    botId,
    statuses: BOT_ITEM_OPEN_STATUSES,
    chatIds: [chatId],
    limit: 1
  })
  return page.items.length > 0
}

/** The enabled waits and automations that run in this chat; closing the chat cancels them. */
function waitsInChat(runtime: OrcaRuntimeService, botId: string, chatId: string): string[] {
  const records = readAgentSessionRecordStore()
  const root = (id: string): string =>
    records && isOrcaSessionId(id) ? createCanonicalOrcaSessionResolver(records)(id) : id
  return (runtime.requireStore().listAutomations?.() ?? [])
    .filter(
      (automation) =>
        automation.enabled &&
        automation.bot?.botId === botId &&
        automation.bot.runsIn === 'chat' &&
        automation.bot.chat !== undefined &&
        root(automation.bot.chat.sessionId) === chatId
    )
    .map((automation) => automation.name)
}

/** Whether a worker still runs in the chat; an unreadable tree counts as running. */
async function chatHasLiveWorker(
  runtime: OrcaRuntimeService,
  botId: string,
  chatId: string
): Promise<boolean> {
  try {
    const { tree } = await readSharedBotChatTreeParts(runtime, { botId })
    const chat = tree?.chats.find((entry) => entry.chatId === chatId)
    return chat !== undefined && chatIsGoing(chat)
  } catch {
    return true
  }
}

async function readChatHolds(
  runtime: OrcaRuntimeService,
  botId: string,
  chatId: string
): Promise<BotChatHolds> {
  return {
    openItem: await chatHasOpenItem(runtime, botId, chatId),
    liveWorker: await chatHasLiveWorker(runtime, botId, chatId),
    waits: waitsInChat(runtime, botId, chatId)
  }
}

export type BotChatCloseResult =
  | { closed: true; chatId: string; title: string | null; cancelledWaits: readonly string[] }
  | {
      closed: false
      chatId: string
      refusal: BotChatCloseRefusal | 'not-found' | 'stop-failed'
      /** What closing would cancel: the waits and automations that run in the chat. */
      waits?: readonly string[]
    }

/** Closes one of a bot's chats by the id `orca bot chats` prints. */
export async function closeBotChat(
  runtime: OrcaRuntimeService,
  bot: Pick<Bot, 'id' | 'folderWorkspaceId' | 'chatSessionId' | 'shares'>,
  chatId: string,
  options: { callerSessionId: string | null; force: boolean }
): Promise<BotChatCloseResult> {
  const rows = await readBotChats(runtime, bot, options.callerSessionId, true)
  const row = rows.find((entry) => entry.id === chatId)
  if (!row) {
    return { closed: false, chatId, refusal: 'not-found' }
  }
  const holds =
    row.home || row.self || row.closed
      ? NO_BOT_CHAT_HOLDS
      : options.force
        ? { ...NO_BOT_CHAT_HOLDS, waits: waitsInChat(runtime, bot.id, chatId) }
        : await readChatHolds(runtime, bot.id, chatId)
  const refusal = botChatCloseRefusal(row, holds, options.force)
  if (refusal) {
    return { closed: false, chatId, refusal, ...(holds.waits.length ? { waits: holds.waits } : {}) }
  }
  const outcome = await closeReplacedBotChat(runtime, chatId)
  return outcome.stopped
    ? { closed: true, chatId, title: row.title, cancelledWaits: holds.waits }
    : { closed: false, chatId, refusal: 'stop-failed' }
}

/** Closes each enabled bot's quiet chats with no open item, live worker, wait or automation. Returns how many it closed. */
export async function sweepQuietBotChats(
  runtime: OrcaRuntimeService,
  now: number
): Promise<number> {
  let closed = 0
  for (const bot of runtime.bots.list()) {
    const rows = await readBotChats(runtime, bot, null)
    let botCloses = 0
    for (const row of rows.filter((entry) => isQuietBotChat(entry, now))) {
      if (botCloses >= SWEEP_CLOSES_PER_BOT) {
        break
      }
      const result = await closeBotChat(runtime, bot, row.id, {
        callerSessionId: null,
        force: false
      }).catch((error: unknown) => {
        console.warn('[bots] could not close a quiet chat', error)
        return null
      })
      if (result?.closed) {
        botCloses += 1
      }
    }
    closed += botCloses
  }
  return closed
}

const lastSweepAt = new WeakMap<object, number>()

/** Runs from the scheduler's minute tick; sweeps at most every 15 minutes, and not at all when the setting is off. */
export async function sweepQuietBotChatsIfDue(
  runtime: OrcaRuntimeService,
  now = Date.now()
): Promise<void> {
  if (
    !runtime.bots.enabled() ||
    runtime.requireStore().getSettings().botsAutoCloseQuietChats === false ||
    now - (lastSweepAt.get(runtime) ?? 0) < SWEEP_EVERY_MS
  ) {
    return
  }
  lastSweepAt.set(runtime, now)
  await sweepQuietBotChats(runtime, now)
}
