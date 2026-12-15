import { BOT_CHAT_ID_PREFIX } from '../../../../shared/bots/bot-chat-row'
import { BotChatClose } from '../../../../shared/rpc-contract/bots-params'
import { closeBotChat } from '../../../bots/bot-chat-close'
import { LOOK_AROUND_REFUSAL } from '../../../bots/bot-look-around-policy'
import { defineMethod, InvalidArgumentError, notShared } from '../core'
import { botNamed, namedOrCallerBot } from './bots-caller-bot'

/** Closes one chat: never a Home Chat, and not one an open item links unless `force`. */
export const BOT_CHATS_CLOSE_METHOD = defineMethod({
  name: 'bots.chats.close',
  ...notShared('workspace'),
  params: BotChatClose,
  handler: async (params, context) => {
    const { runtime } = context
    const { bot, caller } = params.bot
      ? { bot: botNamed(runtime, params.bot), caller: undefined }
      : namedOrCallerBot(params, context)
    const asking =
      caller ?? (context.pairedDeviceId === undefined ? params.callerSessionId : undefined)
    if (asking && runtime.lookAround?.botOfLook(asking)) {
      throw new InvalidArgumentError(LOOK_AROUND_REFUSAL)
    }
    const raw = params.chatId.trim()
    const chatId = raw.startsWith(BOT_CHAT_ID_PREFIX) ? raw.slice(BOT_CHAT_ID_PREFIX.length) : raw
    const result = await closeBotChat(runtime, bot, chatId, {
      callerSessionId: asking ?? null,
      force: params.force === true
    })
    if (!result.closed) {
      throw new InvalidArgumentError(
        botChatCloseRefusalText(bot.name, chatId, result.refusal, result.waits ?? [])
      )
    }
    return {
      bot: bot.name,
      chatId,
      title: result.title,
      cancelledWaits: result.cancelledWaits,
      disabledWaits: result.disabledWaits,
      failedWaits: result.failedWaits
    }
  }
})

function botChatCloseRefusalText(
  bot: string,
  chatId: string,
  refusal: string,
  waits: readonly string[]
): string {
  switch (refusal) {
    case 'home':
      return `${chatId} is ${bot}'s Home Chat; Orca never closes it.`
    case 'self':
      return `${chatId} is the chat running this command; close another one.`
    case 'already-closed':
      return `${chatId} is already closed.`
    case 'open-item':
      return `${chatId} is linked to an open item. Finish or cancel the item, or pass --force.`
    case 'live-worker':
      return `${chatId} still has a worker running. Let it finish, or pass --force.`
    case 'active-wait':
      return `${chatId} owns ${waits.length} active wait or automation(s): ${waits.join(', ')}. They would fail once the chat is closed. Finish them, or pass --force to close it and turn them off.`
    case 'woke':
      return `${chatId} started working again, so it stays open.`
    case 'stop-failed':
      return `${chatId} could not be stopped, so it stays open.`
    default:
      return `${bot} has no chat ${chatId}. \`orca bot chats --bot ${bot}\` lists them.`
  }
}
