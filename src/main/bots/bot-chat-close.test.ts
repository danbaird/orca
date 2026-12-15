import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotChatRow } from '../../shared/bots/bot-chat-row'

const DAY = 24 * 60 * 60 * 1000
const NOW = 1_000 * DAY

const mocks = vi.hoisted(() => ({
  rows: new Array<unknown>(),
  closeReplacedBotChat: vi.fn()
}))

vi.mock('../runtime/rpc/methods/bots-chats', () => ({ readBotChats: async () => mocks.rows }))
vi.mock('./bot-chat-replacement', () => ({ closeReplacedBotChat: mocks.closeReplacedBotChat }))

const { closeBotChat, sweepQuietBotChats } = await import('./bot-chat-close')

function row(id: string, over: Partial<BotChatRow> = {}): BotChatRow {
  return {
    id,
    title: id,
    lastActivityAt: NOW - 2 * DAY,
    lastAsked: null,
    lastSaid: null,
    home: false,
    self: false,
    closed: false,
    ...over
  }
}

function runtime(openItemChats: string[]) {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: fake runtime with only the members the close path reads
  return {
    bots: { list: () => [BOT] },
    botItems: {
      store: () => ({
        list: async (q: { chatIds: string[] }) => ({
          items: openItemChats.includes(q.chatIds[0]!) ? [{}] : []
        })
      })
    }
  } as never
}

// oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: fixture bot with only the fields the close path reads
const BOT = { id: 'bot-1', folderWorkspaceId: 'w', chatSessionId: 'home', shares: [] } as never

describe('bot chat close', () => {
  beforeEach(() => {
    mocks.closeReplacedBotChat.mockReset().mockResolvedValue({ stopped: true })
  })

  it('refuses a Home chat, even with force', async () => {
    mocks.rows = [row('home', { home: true })]
    const result = await closeBotChat(runtime([]), BOT, 'home', {
      callerSessionId: null,
      force: true
    })
    expect(result).toEqual({ closed: false, chatId: 'home', refusal: 'home' })
    expect(mocks.closeReplacedBotChat).not.toHaveBeenCalled()
  })

  it('refuses a chat linked to an open item unless forced', async () => {
    mocks.rows = [row('c1')]
    const refused = await closeBotChat(runtime(['c1']), BOT, 'c1', {
      callerSessionId: null,
      force: false
    })
    expect(refused).toEqual({ closed: false, chatId: 'c1', refusal: 'open-item' })
    const forced = await closeBotChat(runtime(['c1']), BOT, 'c1', {
      callerSessionId: null,
      force: true
    })
    expect(forced.closed).toBe(true)
    expect(mocks.closeReplacedBotChat).toHaveBeenCalledTimes(1)
  })

  it('closes a chat with no open item', async () => {
    mocks.rows = [row('c2')]
    const result = await closeBotChat(runtime([]), BOT, 'c2', {
      callerSessionId: null,
      force: false
    })
    expect(result).toEqual({ closed: true, chatId: 'c2', title: 'c2' })
  })
})

describe('quiet chat sweep', () => {
  beforeEach(() => {
    mocks.closeReplacedBotChat.mockReset().mockResolvedValue({ stopped: true })
  })

  it('closes only quiet, unlinked, non-Home chats', async () => {
    mocks.rows = [
      row('quiet'),
      row('recent', { lastActivityAt: NOW - 2 * 60 * 60 * 1000 }),
      row('linked'),
      row('home', { home: true }),
      row('gone', { closed: true })
    ]
    const closed = await sweepQuietBotChats(runtime(['linked']), NOW)
    expect(closed).toBe(1)
    expect(mocks.closeReplacedBotChat.mock.calls.map((call) => call[1])).toEqual(['quiet'])
  })
})
