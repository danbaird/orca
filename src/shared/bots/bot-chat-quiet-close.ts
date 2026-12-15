// When a bot chat may be closed: by `orca bot chats close`, and by the quiet-chat sweep.
import type { BotChatRow } from './bot-chat-row'

/** A chat this long without activity is quiet. */
export const QUIET_BOT_CHAT_CLOSE_AGE_MS = 24 * 60 * 60 * 1000

export type BotChatCloseRefusal =
  | 'home'
  | 'self'
  | 'already-closed'
  | 'open-item'
  | 'live-worker'
  | 'active-wait'

/** What still hangs on a chat: closing it ends them (a close cancels the waits it created). */
export type BotChatHolds = { openItem: boolean; liveWorker: boolean; waits: readonly string[] }

export const NO_BOT_CHAT_HOLDS: BotChatHolds = { openItem: false, liveWorker: false, waits: [] }

type CloseRow = Pick<BotChatRow, 'home' | 'self' | 'closed'>

/** Why a chat must not be closed, or null. An open linked item, a live worker or an active wait or
 *  automation in it refuses unless `force` is given. */
export function botChatCloseRefusal(
  row: CloseRow,
  holds: BotChatHolds,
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
  if (force) {
    return null
  }
  if (holds.openItem) {
    return 'open-item'
  }
  if (holds.liveWorker) {
    return 'live-worker'
  }
  return holds.waits.length > 0 ? 'active-wait' : null
}

/** The sweep's rule: never a Home Chat, quiet for over a day, and nothing hanging on it (caller checks `BotChatHolds`). */
export function isQuietBotChat(row: CloseRow & Pick<BotChatRow, 'lastActivityAt'>, now: number) {
  return (
    !row.home && !row.self && !row.closed && now - row.lastActivityAt > QUIET_BOT_CHAT_CLOSE_AGE_MS
  )
}
