import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotChatRow } from '../../shared/bots/bot-chat-row'

const DAY = 24 * 60 * 60 * 1000
const NOW = 1_000 * DAY

const mocks = vi.hoisted(() => ({
  rows: new Array<unknown>(),
  closeReplacedBotChat: vi.fn(),
  workingChats: new Array<string>()
}))

vi.mock('../runtime/rpc/methods/bots-chats', () => ({ readBotChats: async () => mocks.rows }))
vi.mock('./bot-chat-tree-host', () => ({
  readSharedBotChatTreeParts: async () => ({
    tree: {
      chats: mocks.workingChats.map((chatId) => ({ chatId, live: 'idle', runningTotal: 1 }))
    }
  })
}))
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

function runtime(openItemChats: string[], waitChats: string[] = []) {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: fake runtime with only the members the close path reads
  return {
    bots: { list: () => [BOT] },
    requireStore: () => ({
      listAutomations: () =>
        waitChats.map((chat) => ({
          name: `wait in ${chat}`,
          enabled: true,
          bot: { botId: 'bot-1', runsIn: 'chat', chat: { sessionId: chat } }
        }))
    }),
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
    mocks.workingChats = []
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

  it('refuses a chat owning an active wait, naming it, unless forced', async () => {
    mocks.rows = [row('c3')]
    const refused = await closeBotChat(runtime([], ['c3']), BOT, 'c3', {
      callerSessionId: null,
      force: false
    })
    expect(refused).toEqual({
      closed: false,
      chatId: 'c3',
      refusal: 'active-wait',
      waits: ['wait in c3']
    })
    const forced = await closeBotChat(runtime([], ['c3']), BOT, 'c3', {
      callerSessionId: null,
      force: true
    })
    expect(forced).toMatchObject({ closed: true, cancelledWaits: ['wait in c3'] })
  })

  it('refuses a chat with a live worker unless forced', async () => {
    mocks.rows = [row('c4')]
    mocks.workingChats = ['c4']
    const refused = await closeBotChat(runtime([]), BOT, 'c4', {
      callerSessionId: null,
      force: false
    })
    expect(refused).toEqual({ closed: false, chatId: 'c4', refusal: 'live-worker' })
  })

  it('closes a chat with no open item', async () => {
    mocks.rows = [row('c2')]
    const result = await closeBotChat(runtime([]), BOT, 'c2', {
      callerSessionId: null,
      force: false
    })
    expect(result).toEqual({ closed: true, chatId: 'c2', title: 'c2', cancelledWaits: [] })
  })
})

describe('quiet chat sweep', () => {
  beforeEach(() => {
    mocks.closeReplacedBotChat.mockReset().mockResolvedValue({ stopped: true })
    mocks.workingChats = []
  })

  it('leaves open a quiet chat that owns an active wait or has a live worker', async () => {
    mocks.rows = [row('waiting'), row('working'), row('idle')]
    mocks.workingChats = ['working']
    const closed = await sweepQuietBotChats(runtime([], ['waiting']), NOW)
    expect(closed).toBe(1)
    expect(mocks.closeReplacedBotChat.mock.calls.map((call) => call[1])).toEqual(['idle'])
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
