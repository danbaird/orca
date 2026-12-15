import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotChatRow } from '../../shared/bots/bot-chat-row'

const DAY = 24 * 60 * 60 * 1000
const MIN = 60 * 1000
const NOW = 1_000 * DAY

const mocks = vi.hoisted(() => ({
  rows: new Array<unknown>(),
  /** Rows a later read sees, once set: a chat woke up after the first read. */
  laterRows: new Array<unknown>(),
  readCount: 0,
  /** The chat tree: whether each listed chat is going. A chat absent here is not in the tree. */
  tree: new Map<string, boolean>(),
  workState: 'idle',
  closeSession: vi.fn(),
  dropMail: vi.fn(),
  deleteWait: vi.fn(),
  claimed: false
}))

vi.mock('../runtime/rpc/methods/bots-chats', () => ({
  readBotChats: async () => {
    mocks.readCount += 1
    return mocks.readCount > 1 && mocks.laterRows.length > 0 ? mocks.laterRows : mocks.rows
  }
}))
vi.mock('./bot-chat-tree-host', () => ({
  readSharedBotChatTreeParts: async () => ({
    tree: {
      chats: [...mocks.tree].map(([chatId, going]) => ({
        chatId,
        live: 'idle',
        runningTotal: going ? 1 : 0
      }))
    }
  })
}))
vi.mock('./bot-chat-replacement', () => ({
  closeReplacedBotChat: async (
    _runtime: unknown,
    sessionId: string,
    close: (id: string, options: Record<string, unknown>) => Promise<unknown>
  ) => close(sessionId, {})
}))
vi.mock('../runtime/agent-session/lifecycle/structured-agent-session-close', () => ({
  closeStructuredAgentSessionChild: async (
    sessionId: string,
    options: { admitClose?: (work: { sessionId: string; state: string }) => boolean }
  ) => {
    const admitted = options.admitClose?.({ sessionId, state: mocks.workState }) ?? true
    if (admitted) {
      mocks.closeSession(sessionId)
    }
    return { stopped: admitted }
  }
}))
vi.mock('../../shared/automation-once', () => ({ onceClaimed: () => mocks.claimed }))
vi.mock('./bot-wait-cancel', () => ({ deleteAutomationRecordingCancelledWait: mocks.deleteWait }))
vi.mock('../runtime/rpc/methods/orchestration/messaging/bot-request-outcome', () => ({
  dropUnreadBotRequests: mocks.dropMail
}))

const {
  closeBotChat,
  sweepQuietBotChats,
  sweepQuietBotChatsIfDue,
  SWEEP_CLOSES_PER_BOT,
  SWEEP_EVERY_MS
} = await import('./bot-chat-close')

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

type Fake = {
  openItemChats?: string[]
  /** Chats with a --once wait aimed at them. */
  waitChats?: string[]
  /** Chats with a recurring automation aimed at them. */
  recurringChats?: string[]
  setting?: boolean
  paused?: boolean
}

function runtime(fake: Fake = {}) {
  const updateAutomation = vi.fn(async (..._args: unknown[]) => ({}))
  const bot = {
    id: 'bot-1',
    folderWorkspaceId: 'w',
    chatSessionId: 'home',
    shares: [],
    paused: fake.paused === true
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: fake runtime with only the members the close path reads
  const rt = {
    bots: { list: () => [bot], enabled: () => true },
    requireStore: () => ({
      getSettings: () => ({ botsAutoCloseQuietChats: fake.setting }),
      listAutomations: () =>
        [
          ...(fake.waitChats ?? []).map((chat) => ({ chat, id: `auto-${chat}`, once: {} })),
          ...(fake.recurringChats ?? []).map((chat) => ({ chat, id: `rec-${chat}` }))
        ].map(({ chat, id, ...rest }) => ({
          id,
          name: `${id} in ${chat}`,
          enabled: true,
          bot: { botId: 'bot-1', runsIn: 'chat', chat: { sessionId: chat } },
          ...rest
        }))
    }),
    botItems: {
      store: () => ({
        list: async () => ({
          items: (fake.openItemChats ?? []).map((chatId) => ({
            chatId,
            lastActivityAt: 1,
            number: 1
          }))
        })
      })
    },
    listAutomationRuns: () => [],
    updateAutomation
  } as never
  return { rt, updateAutomation }
}

// oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: fixture bot with only the fields the close path reads
const BOT = { id: 'bot-1', folderWorkspaceId: 'w', chatSessionId: 'home', shares: [] } as never
const ASK = { callerSessionId: null, force: false }

beforeEach(() => {
  mocks.rows = []
  mocks.laterRows = []
  mocks.readCount = 0
  mocks.tree = new Map()
  mocks.workState = 'idle'
  mocks.closeSession.mockReset()
  mocks.dropMail.mockReset().mockResolvedValue(undefined)
  mocks.claimed = false
  mocks.deleteWait.mockReset().mockResolvedValue({ removed: true, id: '' })
})

describe('closeBotChat', () => {
  it('refuses a Home chat, the asking chat and a closed chat, even with force', async () => {
    mocks.rows = [
      row('home', { home: true }),
      row('me', { self: true }),
      row('old', { closed: true })
    ]
    const { rt } = runtime()
    for (const [id, refusal] of [
      ['home', 'home'],
      ['me', 'self'],
      ['old', 'already-closed']
    ] as const) {
      expect(await closeBotChat(rt, BOT, id, { ...ASK, force: true })).toEqual({
        closed: false,
        chatId: id,
        refusal
      })
    }
    expect(mocks.closeSession).not.toHaveBeenCalled()
  })

  it('refuses an open-item chat unless forced', async () => {
    mocks.rows = [row('c1')]
    mocks.tree = new Map([['c1', false]])
    const { rt } = runtime({ openItemChats: ['c1'] })
    expect(await closeBotChat(rt, BOT, 'c1', ASK)).toMatchObject({ refusal: 'open-item' })
    expect(await closeBotChat(rt, BOT, 'c1', { ...ASK, force: true })).toMatchObject({
      closed: true
    })
  })

  it('holds a chat missing from the tree, as a worker chat is', async () => {
    mocks.rows = [row('worker')]
    const { rt } = runtime()
    expect(await closeBotChat(rt, BOT, 'worker', ASK)).toMatchObject({ refusal: 'live-worker' })
    expect(mocks.closeSession).not.toHaveBeenCalled()
  })

  it('holds a chat whose tree entry is going', async () => {
    mocks.rows = [row('busy')]
    mocks.tree = new Map([['busy', true]])
    const { rt } = runtime()
    expect(await closeBotChat(rt, BOT, 'busy', ASK)).toMatchObject({ refusal: 'live-worker' })
  })

  it('refuses a chat with an active wait, naming it', async () => {
    mocks.rows = [row('c3')]
    mocks.tree = new Map([['c3', false]])
    const { rt, updateAutomation } = runtime({ waitChats: ['c3'] })
    expect(await closeBotChat(rt, BOT, 'c3', ASK)).toEqual({
      closed: false,
      chatId: 'c3',
      refusal: 'active-wait',
      waits: ['auto-c3 in c3']
    })
    expect(mocks.deleteWait).not.toHaveBeenCalled()
    expect(updateAutomation).not.toHaveBeenCalled()
  })

  it('a forced close deletes a once-wait as cancelled and turns a recurring automation off', async () => {
    mocks.rows = [row('c3')]
    mocks.tree = new Map([['c3', false]])
    const { rt, updateAutomation } = runtime({ waitChats: ['c3'], recurringChats: ['c3'] })
    const forced = await closeBotChat(rt, BOT, 'c3', { ...ASK, force: true })
    expect(forced).toMatchObject({
      closed: true,
      cancelledWaits: ['auto-c3 in c3'],
      disabledWaits: ['rec-c3 in c3'],
      failedWaits: []
    })
    expect(mocks.deleteWait).toHaveBeenCalledWith(rt, 'auto-c3', undefined)
    expect(updateAutomation).toHaveBeenCalledTimes(1)
    expect(updateAutomation).toHaveBeenCalledWith('rec-c3', { enabled: false })
  })

  it('does not list a once-wait as cancelled when nothing was removed or a run already claimed it', async () => {
    mocks.rows = [row('c3')]
    mocks.tree = new Map([['c3', false]])
    const { rt } = runtime({ waitChats: ['c3'] })
    mocks.deleteWait.mockResolvedValue({ removed: false, id: 'auto-c3' })
    expect(await closeBotChat(rt, BOT, 'c3', { ...ASK, force: true })).toMatchObject({
      closed: true,
      cancelledWaits: [],
      failedWaits: ['auto-c3 in c3']
    })
    mocks.rows = [row('c3')]
    mocks.claimed = true
    mocks.deleteWait.mockResolvedValue({ removed: true, id: 'auto-c3' })
    expect(await closeBotChat(rt, BOT, 'c3', { ...ASK, force: true })).toMatchObject({
      cancelledWaits: [],
      failedWaits: ['auto-c3 in c3']
    })
  })

  it('a failure stopping an automation leaves the close a success and lists what failed', async () => {
    mocks.rows = [row('c3')]
    mocks.tree = new Map([['c3', false]])
    mocks.deleteWait.mockRejectedValue(new Error('delete failed'))
    const { rt, updateAutomation } = runtime({ waitChats: ['c3'], recurringChats: ['c3'] })
    updateAutomation.mockRejectedValue(new Error('update failed'))
    const forced = await closeBotChat(rt, BOT, 'c3', { ...ASK, force: true })
    expect(forced).toMatchObject({
      closed: true,
      cancelledWaits: [],
      disabledWaits: [],
      failedWaits: ['auto-c3 in c3', 'rec-c3 in c3']
    })
    expect(mocks.closeSession).toHaveBeenCalledWith('c3')
    expect(mocks.dropMail).toHaveBeenCalledWith(rt, 'bot-1', 'closed', 'c3')
  })

  it("drops the chat's unread bot requests when it closes, and not when it stays open", async () => {
    mocks.rows = [row('c2'), row('c5')]
    mocks.tree = new Map([
      ['c2', false],
      ['c5', true]
    ])
    const { rt } = runtime()
    await closeBotChat(rt, BOT, 'c5', ASK)
    expect(mocks.dropMail).not.toHaveBeenCalled()
    await closeBotChat(rt, BOT, 'c2', ASK)
    expect(mocks.dropMail).toHaveBeenCalledWith(rt, 'bot-1', 'closed', 'c2')
  })
})

describe('sweepQuietBotChats', () => {
  it('closes only quiet chats nothing hangs on, and leaves held ones open', async () => {
    mocks.rows = [
      row('quiet'),
      row('recent', { lastActivityAt: NOW - 2 * 60 * MIN }),
      row('linked'),
      row('waiting'),
      row('working'),
      row('unlisted'),
      row('home', { home: true }),
      row('gone', { closed: true })
    ]
    mocks.tree = new Map([
      ['quiet', false],
      ['recent', false],
      ['linked', false],
      ['waiting', false],
      ['working', true]
    ])
    const { rt } = runtime({ openItemChats: ['linked'], waitChats: ['waiting'] })
    expect(await sweepQuietBotChats(rt, NOW)).toBe(1)
    expect(mocks.closeSession.mock.calls).toEqual([['quiet']])
  })

  it('skips a paused bot', async () => {
    mocks.rows = [row('quiet')]
    mocks.tree = new Map([['quiet', false]])
    const { rt } = runtime({ paused: true })
    expect(await sweepQuietBotChats(rt, NOW)).toBe(0)
  })

  it('leaves a chat that woke after the first read', async () => {
    mocks.rows = [row('woke')]
    mocks.laterRows = [row('woke', { lastActivityAt: NOW })]
    mocks.tree = new Map([['woke', false]])
    const { rt } = runtime()
    expect(await sweepQuietBotChats(rt, NOW, () => NOW)).toBe(0)
    expect(mocks.closeSession).not.toHaveBeenCalled()
  })

  it('leaves a chat that started a turn before the close was admitted', async () => {
    mocks.rows = [row('turn')]
    mocks.tree = new Map([['turn', false]])
    mocks.workState = 'busy'
    const { rt } = runtime()
    expect(await sweepQuietBotChats(rt, NOW)).toBe(0)
    expect(mocks.closeSession).not.toHaveBeenCalled()
    expect(mocks.dropMail).not.toHaveBeenCalled()
  })

  it('closes at most the per-bot cap in one sweep', async () => {
    const ids = Array.from({ length: SWEEP_CLOSES_PER_BOT + 20 }, (_, index) => `q${index}`)
    mocks.rows = ids.map((id) => row(id))
    mocks.tree = new Map(ids.map((id) => [id, false]))
    const { rt } = runtime()
    expect(await sweepQuietBotChats(rt, NOW)).toBe(SWEEP_CLOSES_PER_BOT)
  })
})

describe('sweepQuietBotChatsIfDue', () => {
  function quietRuntime(setting: boolean | undefined) {
    mocks.rows = [row('quiet')]
    mocks.tree = new Map([['quiet', false]])
    return runtime({ setting }).rt
  }

  it('does nothing unless the setting is true', async () => {
    for (const setting of [undefined, false]) {
      const rt = quietRuntime(setting)
      await sweepQuietBotChatsIfDue(rt, NOW)
      await sweepQuietBotChatsIfDue(rt, NOW + SWEEP_EVERY_MS)
      expect(mocks.closeSession).not.toHaveBeenCalled()
    }
  })

  it('judges the recheck by the current time, not the time the sweep began', async () => {
    const start = NOW + 5 * DAY
    vi.useFakeTimers()
    vi.setSystemTime(start + 60 * MIN)
    try {
      mocks.rows = [row('q', { lastActivityAt: start - DAY - MIN })]
      // Quiet only an hour after the sweep began: a clock frozen at `start` would skip it.
      mocks.laterRows = [row('q', { lastActivityAt: start - DAY + 30 * MIN })]
      mocks.tree = new Map([['q', false]])
      const { rt } = runtime({ setting: true })
      await sweepQuietBotChatsIfDue(rt, start)
      await sweepQuietBotChatsIfDue(rt, start + SWEEP_EVERY_MS)
      expect(mocks.closeSession).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('waits one full interval before the first sweep, then sweeps once per interval', async () => {
    const rt = quietRuntime(true)
    const start = NOW + DAY
    await sweepQuietBotChatsIfDue(rt, start)
    await sweepQuietBotChatsIfDue(rt, start + SWEEP_EVERY_MS - 1)
    expect(mocks.closeSession).not.toHaveBeenCalled()
    await sweepQuietBotChatsIfDue(rt, start + SWEEP_EVERY_MS)
    expect(mocks.closeSession).toHaveBeenCalledTimes(1)
    await sweepQuietBotChatsIfDue(rt, start + SWEEP_EVERY_MS + 1)
    expect(mocks.closeSession).toHaveBeenCalledTimes(1)
  })
})
