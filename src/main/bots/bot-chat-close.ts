// Closing a bot's chat from the CLI and the quiet-chat sweep. A close stops the chat through
// `closeReplacedBotChat` (its Runs retired, history kept), then tells the senders of mail it never
// read, as a deleted or replaced chat does.
import { BOT_ITEM_OPEN_STATUSES } from '../../shared/bots/bot-items'
import {
  botChatCloseRefusal,
  isQuietBotChat,
  NO_BOT_CHAT_HOLDS,
  type BotChatCloseRefusal,
  type BotChatHolds
} from '../../shared/bots/bot-chat-quiet-close'
import type { BotChatRow } from '../../shared/bots/bot-chat-row'
import { isOrcaSessionId } from '../../shared/agent-session/identity/orca-session-address'
import { chatIsGoing } from '../../shared/bots/bot-chat-tree'
import type { Bot } from '../../shared/bot-types'
import { createCanonicalOrcaSessionResolver } from '../runtime/orchestration/addressing/session-lineage/canonical-orca-session-id'
import { readAgentSessionRecordStore } from '../runtime/orchestration/addressing/session-lineage/structured-session-lineage'
import { closeStructuredAgentSessionChild } from '../runtime/agent-session/lifecycle/structured-agent-session-close'
import { dropUnreadBotRequests } from '../runtime/rpc/methods/orchestration/messaging/bot-request-outcome'
import { readSharedBotChatTreeParts } from './bot-chat-tree-host'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { readBotChats } from '../runtime/rpc/methods/bots-chats'
import { closeReplacedBotChat } from './bot-chat-replacement'
import { deleteAutomationRecordingCancelledWait } from './bot-wait-cancel'
import { onceClaimed } from '../../shared/automation-once'

/** Per bot per sweep: closes, and attempts (a close tried, whether or not it went through). */
export const SWEEP_CLOSES_PER_BOT = 50
export const SWEEP_ATTEMPTS_PER_BOT = 100
export const SWEEP_EVERY_MS = 15 * 60 * 1000

type BotRef = Pick<Bot, 'id' | 'folderWorkspaceId' | 'chatSessionId' | 'shares'>
type AutomationRef = { id: string; name: string; chatId: string; once: boolean }

/** What a bot's chats hang on, read once and shared by every chat judged against it. */
type BotHoldReads = {
  /** Whether each chat of the tree is going, by id; null when the tree could not be read. */
  tree: ReadonlyMap<string, boolean> | null
  openItemChats: ReadonlySet<string>
  automations: readonly AutomationRef[]
}

const ITEMS_PAGE = 500

async function readOpenItemChats(runtime: OrcaRuntimeService, botId: string): Promise<Set<string>> {
  const chats = new Set<string>()
  const store = runtime.botItems.store()
  let cursor: { at: number; number: number } | undefined
  for (;;) {
    const page = await store.list({
      botId,
      statuses: BOT_ITEM_OPEN_STATUSES,
      limit: ITEMS_PAGE,
      ...(cursor ? { cursor } : {})
    })
    page.items.forEach((item) => chats.add(item.chatId))
    const last = page.items.at(-1)
    if (page.items.length < ITEMS_PAGE || !last) {
      return chats
    }
    cursor = { at: last.lastActivityAt, number: last.number }
  }
}

/** The enabled automations that run in a chat (a --once wait, a watch-pr, a recurring one). */
function readChatAutomations(runtime: OrcaRuntimeService, botId: string): AutomationRef[] {
  const records = readAgentSessionRecordStore()
  const root = (id: string): string =>
    records && isOrcaSessionId(id) ? createCanonicalOrcaSessionResolver(records)(id) : id
  return (runtime.requireStore().listAutomations?.() ?? []).flatMap((automation) =>
    automation.enabled &&
    automation.bot?.botId === botId &&
    automation.bot.runsIn === 'chat' &&
    automation.bot.chat !== undefined
      ? [
          {
            id: automation.id,
            name: automation.name,
            chatId: root(automation.bot.chat.sessionId),
            once: automation.once !== undefined
          }
        ]
      : []
  )
}

async function readTree(
  runtime: OrcaRuntimeService,
  botId: string
): Promise<Map<string, boolean> | null> {
  try {
    const { tree } = await readSharedBotChatTreeParts(runtime, { botId })
    return tree ? new Map(tree.chats.map((chat) => [chat.chatId, chatIsGoing(chat)])) : null
  } catch {
    return null
  }
}

async function readBotHoldReads(runtime: OrcaRuntimeService, botId: string): Promise<BotHoldReads> {
  return {
    tree: await readTree(runtime, botId),
    openItemChats: await readOpenItemChats(runtime, botId),
    automations: readChatAutomations(runtime, botId)
  }
}

/** A chat the tree does not list (a worker chat) or an unreadable tree is unknown, so it is held. */
function holdsOf(chatId: string, reads: BotHoldReads): BotChatHolds {
  const going = reads.tree?.get(chatId)
  return {
    openItem: reads.openItemChats.has(chatId),
    liveWorker: going === undefined || going,
    waits: reads.automations.filter((entry) => entry.chatId === chatId).map((entry) => entry.name)
  }
}

export type BotChatCloseResult =
  | {
      closed: true
      chatId: string
      title: string | null
      /** Once-waits deleted as cancelled. */
      cancelledWaits: readonly string[]
      /** Recurring automations turned off. */
      disabledWaits: readonly string[]
      /** Automations the close could not change; they are still on and would fail into the closed chat. */
      failedWaits: readonly string[]
    }
  | {
      closed: false
      chatId: string
      refusal: BotChatCloseRefusal | 'not-found' | 'stop-failed' | 'woke'
      /** The waits and automations aimed at the chat. */
      waits?: readonly string[]
    }

async function closeChatNow(
  runtime: OrcaRuntimeService,
  bot: BotRef,
  row: BotChatRow,
  reads: BotHoldReads,
  options: { onlyIfIdle: boolean }
): Promise<BotChatCloseResult> {
  const waits = reads.automations.filter((entry) => entry.chatId === row.id)
  const outcome = await closeReplacedBotChat(runtime, row.id, (sessionId, closeOptions) =>
    closeStructuredAgentSessionChild(sessionId, {
      ...closeOptions,
      // The last word in the session lane: a chat that began a turn since the read is left alone.
      ...(options.onlyIfIdle ? { admitClose: (work) => work.state === 'idle' } : {})
    })
  )
  if (!outcome.stopped) {
    return { closed: false, chatId: row.id, refusal: options.onlyIfIdle ? 'woke' : 'stop-failed' }
  }
  // Mail it never read goes back to its senders, as for a deleted chat.
  await dropUnreadBotRequests(runtime, bot.id, 'closed', row.id)
  // Nothing cancels a chat's automations when it closes and they would fail on their next run: a
  // wait is deleted as cancelled (item event and chat card written), a recurring one turned off.
  const cancelledWaits: string[] = []
  const disabledWaits: string[] = []
  const failedWaits: string[] = []
  for (const wait of waits) {
    try {
      if (wait.once) {
        // A run that already claimed the wait ends it by itself; that is not a cancel.
        const claimed = onceClaimed(runtime.listAutomationRuns(wait.id))
        const { removed } = await deleteAutomationRecordingCancelledWait(
          runtime,
          wait.id,
          undefined
        )
        const list = removed && !claimed ? cancelledWaits : failedWaits
        list.push(wait.name)
      } else {
        await runtime.updateAutomation(wait.id, { enabled: false })
        disabledWaits.push(wait.name)
      }
    } catch (error) {
      console.warn('[bots] could not stop an automation of a closed chat', error)
      failedWaits.push(wait.name)
    }
  }
  return {
    closed: true,
    chatId: row.id,
    title: row.title,
    cancelledWaits,
    disabledWaits,
    failedWaits
  }
}

/** Closes one of a bot's chats by the id `orca bot chats` prints. */
export async function closeBotChat(
  runtime: OrcaRuntimeService,
  bot: BotRef,
  chatId: string,
  options: { callerSessionId: string | null; force: boolean }
): Promise<BotChatCloseResult> {
  const row = (await readBotChats(runtime, bot, options.callerSessionId, true)).find(
    (entry) => entry.id === chatId
  )
  if (!row) {
    return { closed: false, chatId, refusal: 'not-found' }
  }
  const unclosable = botChatCloseRefusal(row, NO_BOT_CHAT_HOLDS, true)
  if (unclosable) {
    return { closed: false, chatId, refusal: unclosable }
  }
  const reads = await readBotHoldReads(runtime, bot.id)
  const holds = holdsOf(chatId, reads)
  const refusal = botChatCloseRefusal(row, holds, options.force)
  if (refusal) {
    return { closed: false, chatId, refusal, ...(holds.waits.length ? { waits: holds.waits } : {}) }
  }
  return closeChatNow(runtime, bot, row, reads, { onlyIfIdle: false })
}

/** Closes a bot's quiet chats that nothing hangs on. Returns how many it closed. */
async function sweepBot(
  runtime: OrcaRuntimeService,
  bot: Bot,
  now: number,
  clock: () => number
): Promise<number> {
  const candidates = (await readBotChats(runtime, bot, null)).filter((row) =>
    isQuietBotChat(row, now)
  )
  if (candidates.length === 0) {
    return 0
  }
  const reads = await readBotHoldReads(runtime, bot.id)
  let closes = 0
  let attempts = 0
  for (const candidate of candidates) {
    if (closes >= SWEEP_CLOSES_PER_BOT || attempts >= SWEEP_ATTEMPTS_PER_BOT) {
      break
    }
    if (botChatCloseRefusal(candidate, holdsOf(candidate.id, reads)) !== null) {
      continue
    }
    attempts += 1
    try {
      // Earlier closes took time: judge the chat again as it is now.
      const fresh = (await readBotChats(runtime, bot, null)).find((row) => row.id === candidate.id)
      const freshReads = {
        ...reads,
        openItemChats: await readOpenItemChats(runtime, bot.id),
        automations: readChatAutomations(runtime, bot.id)
      }
      if (
        !fresh ||
        !isQuietBotChat(fresh, clock()) ||
        botChatCloseRefusal(fresh, holdsOf(fresh.id, freshReads)) !== null
      ) {
        continue
      }
      const result = await closeChatNow(runtime, bot, fresh, freshReads, { onlyIfIdle: true })
      closes += result.closed ? 1 : 0
    } catch (error) {
      console.warn('[bots] could not close a quiet chat', error)
    }
  }
  return closes
}

/** Closes each unpaused bot's quiet chats with no open item, live worker, wait or automation. */
export async function sweepQuietBotChats(
  runtime: OrcaRuntimeService,
  now: number,
  clock: () => number = Date.now
): Promise<number> {
  let closed = 0
  for (const bot of runtime.bots.list()) {
    if (!bot.paused) {
      closed += await sweepBot(runtime, bot, now, clock)
    }
  }
  return closed
}

const lastSweepAt = new WeakMap<object, number>()

/** From the scheduler's minute tick. Opt-in (`botsAutoCloseQuietChats === true`); the first sweep waits
 *  one full interval after the first tick, and sweeps then run at most every interval. */
export async function sweepQuietBotChatsIfDue(
  runtime: OrcaRuntimeService,
  now = Date.now(),
  clock: () => number = Date.now
): Promise<void> {
  if (
    !runtime.bots.enabled() ||
    runtime.requireStore().getSettings().botsAutoCloseQuietChats !== true
  ) {
    return
  }
  const last = lastSweepAt.get(runtime)
  if (last === undefined) {
    lastSweepAt.set(runtime, now)
    return
  }
  if (now - last < SWEEP_EVERY_MS) {
    return
  }
  lastSweepAt.set(runtime, now)
  await sweepQuietBotChats(runtime, now, clock)
}
