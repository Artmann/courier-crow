import { afterEach, describe, expect, it } from 'bun:test'

import type { DraftBody, OutgoingMessage } from '../api/types'
import { jsonResponse, mockFetch } from '../test-utils'
import { DraftSaver, type SaverStatus } from './draft-saver'

const originalFetch = globalThis.fetch

afterEach(() => {
  Reflect.set(globalThis, 'fetch', originalFetch)
})

function outgoing(id = 'd1'): OutgoingMessage {
  return {
    attachments: [],
    cc: [],
    createdAt: '2020-03-01T10:42:00Z',
    failureReason: null,
    from: { address: 'hello@acme.dev', name: null },
    id,
    isOutcomeUncertain: false,
    notice: null,
    queuedAt: null,
    rfcMessageId: null,
    sentAt: null,
    state: 'draft',
    subject: '',
    text: '',
    threadId: 't1',
    to: []
  }
}

function pause(milliseconds: number) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

function setup(delay = 30) {
  let text = 'one'
  const statuses: SaverStatus[] = []
  const conflicts: string[] = []

  const saver = new DraftSaver({
    delayInMilliseconds: delay,
    draftId: null,
    getAddress: () => 'hello@acme.dev',
    getBody: (): DraftBody => ({
      attachmentIds: [],
      cc: [],
      subject: 'Hi',
      text,
      to: ['sam@lee.co']
    }),
    onConflict: (message) => {
      conflicts.push(message)
    },
    onStatus: (status) => {
      statuses.push(status)
    }
  })

  return {
    conflicts,
    saver,
    setText: (value: string) => {
      text = value
    },
    statuses
  }
}

function bodyOf(init: RequestInit | undefined): unknown {
  return JSON.parse(String(init?.body))
}

describe('DraftSaver', () => {
  it('creates the draft on the first change and updates it after a pause', async () => {
    const calls: { body: unknown; method: string; path: string }[] = []

    mockFetch((url, init) => {
      calls.push({
        body: bodyOf(init),
        method: init?.method ?? 'GET',
        path: url.pathname
      })

      return jsonResponse(outgoing())
    })

    const { saver, setText, statuses } = setup()

    saver.markChanged()
    await pause(10)

    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'POST /api/mailboxes/hello%40acme.dev/drafts'
    ])

    setText('two')
    saver.markChanged()
    setText('three')
    saver.markChanged()
    await pause(10)

    // Nothing is sent while the person is still typing.
    expect(calls).toHaveLength(1)

    await pause(80)

    expect(calls.slice(1)).toEqual([
      {
        body: {
          attachmentIds: [],
          cc: [],
          subject: 'Hi',
          text: 'three',
          to: ['sam@lee.co']
        },
        method: 'PUT',
        path: '/api/drafts/d1'
      }
    ])
    expect(statuses.at(-1)).toEqual('saved')
    expect(statuses).toContain('saving')

    saver.dispose()
  })

  it('flush saves what is pending and returns the draft id', async () => {
    const calls: string[] = []

    mockFetch((url, init) => {
      calls.push(`${init?.method ?? 'GET'} ${url.pathname}`)

      return jsonResponse(outgoing('d9'))
    })

    const { saver } = setup(10_000)

    await expect(saver.flush()).resolves.toEqual('d9')
    await expect(saver.flush()).resolves.toEqual('d9')

    expect(calls).toEqual(['POST /api/mailboxes/hello%40acme.dev/drafts'])

    saver.dispose()
  })

  it('flush waits for a save in flight and then saves the newer text', async () => {
    const bodies: unknown[] = []

    mockFetch(async (_url, init) => {
      bodies.push(bodyOf(init))
      await pause(30)

      return jsonResponse(outgoing())
    })

    const { saver, setText } = setup(10_000)

    saver.markChanged()
    await pause(5)
    setText('newer')
    saver.markChanged()

    await expect(saver.flush()).resolves.toEqual('d1')

    expect(bodies.map((body) => Reflect.get(Object(body), 'text'))).toEqual([
      'one',
      'newer'
    ])

    saver.dispose()
  })

  it('reports a conflict with the message of the API and stops saving', async () => {
    let calls = 0

    mockFetch((_url, init) => {
      calls += 1

      if (init?.method === 'PUT') {
        return jsonResponse({ message: 'This message was already sent.' }, 409)
      }

      return jsonResponse(outgoing())
    })

    const { conflicts, saver } = setup()

    saver.markChanged()
    await pause(10)
    saver.markChanged()
    await pause(80)

    expect(conflicts).toEqual(['This message was already sent.'])

    saver.markChanged()
    await pause(80)

    expect(calls).toEqual(2)

    saver.dispose()
  })

  it('rejects a flush after a conflict without another request, and reports the conflict once', async () => {
    let calls = 0

    mockFetch((_url, init) => {
      calls += 1

      return init?.method === 'PUT'
        ? jsonResponse({ message: 'This draft was already sent.' }, 409)
        : jsonResponse(outgoing())
    })

    const { conflicts, saver } = setup()

    saver.markChanged()
    await pause(10)
    saver.markChanged()
    await pause(80)

    await expect(saver.flush()).rejects.toThrow('This draft was already sent.')
    await expect(saver.flush()).rejects.toThrow('This draft was already sent.')

    expect(calls).toEqual(2)
    expect(conflicts).toEqual(['This draft was already sent.'])

    saver.dispose()
  })

  it('does nothing after it is disposed, except the last save that dispose asks for', async () => {
    const calls: string[] = []

    mockFetch((url, init) => {
      calls.push(`${init?.method ?? 'GET'} ${url.pathname}`)

      return jsonResponse(outgoing())
    })

    const { saver } = setup(10)

    saver.markChanged()
    await pause(20)
    saver.markChanged()

    await saver.disposeAndFlush()

    expect(calls).toEqual([
      'POST /api/mailboxes/hello%40acme.dev/drafts',
      'PUT /api/drafts/d1'
    ])

    saver.markChanged()
    await pause(50)

    await expect(saver.flush()).resolves.toEqual('d1')
    expect(calls).toHaveLength(2)
  })

  it('does not create a draft when it is disposed before the first change', async () => {
    const calls: string[] = []

    mockFetch((url, init) => {
      calls.push(`${init?.method ?? 'GET'} ${url.pathname}`)

      return jsonResponse(outgoing())
    })

    const { saver } = setup(10)

    await saver.disposeAndFlush()
    saver.markChanged()
    await pause(50)

    expect(calls).toEqual([])
  })

  it('shows an error status when a save fails and saves again on the next change', async () => {
    let fail = true

    mockFetch(() => {
      return fail
        ? jsonResponse({ message: 'The server is busy.' }, 500)
        : jsonResponse(outgoing())
    })

    const { saver, statuses } = setup()

    saver.markChanged()
    await pause(20)

    expect(statuses.at(-1)).toEqual('error')

    fail = false
    saver.markChanged()
    await pause(20)

    expect(statuses.at(-1)).toEqual('saved')

    saver.dispose()
  })
})
