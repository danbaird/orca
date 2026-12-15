// When a bot chat may be closed: by `orca bot chats close`, and by the quiet-chat sweep.
import type { BotChatRow } from './bot-chat-row'

/** A chat this long without activity is quiet. */
export const QUIET_BOT_CHAT_CLOSE_AGE_MS = 24 * 60 * 60 * 1000

export type BotChatCloseRefusal = 'home' | 'self' | 'already-closed' | 'open-item'

type CloseRow = Pick<BotChatRow, 'home' | 'self' | 'closed'>

/** Why a chat must not be closed, or null. An open linked item refuses unless `force` is given. */
export function botChatCloseRefusal(
  row: CloseRow,
  hasOpenItem: boolean,
  force = false
): BotChatCloseRefusal | null {
  if (row.home) {
    return 'home'
  }
  if (row.self) {
    return 'self'
  }
  if (row.closed) {
    return 'already-closed'
  }
  return hasOpenItem && !force ? 'open-item' : null
}

/** The sweep's rule: never a Home Chat, quiet for over a day, and no open item (caller checks items). */
export function isQuietBotChat(row: CloseRow & Pick<BotChatRow, 'lastActivityAt'>, now: number) {
  return (
    !row.home && !row.self && !row.closed && now - row.lastActivityAt > QUIET_BOT_CHAT_CLOSE_AGE_MS
  )
}
