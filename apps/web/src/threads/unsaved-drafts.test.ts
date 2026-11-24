import { afterEach, describe, expect, it } from 'bun:test'

import {
  forgetUnsaved,
  hasUnsavedText,
  loadUnsaved,
  readUnsaved,
  readUnsavedNote,
  rememberUnsaved,
  rememberUnsavedNote,
  subscribeUnsaved,
  type UnsavedDraft
} from './unsaved-drafts'

const storageKey = 'mailbox:unsaved'

function draft(overrides: Partial<UnsavedDraft> = {}): UnsavedDraft {
  return {
    cc: [],
    draftId: 'd1',
    from: 'hello@acme.dev',
    isConflict: false,
    message: 'The server is busy.',
    replyToMessageId: undefined,
    subject: 'Hi',
    text: 'Hello',
    to: ['sam@lee.co'],
    ...overrides
  }
}

afterEach(() => {
  for (const key of ['a', 'b', 'c', 'x']) {
    forgetUnsaved(key)
  }

  for (let index = 0; index < 12; index += 1) {
    forgetUnsaved(`k${index}`)
  }

  window.sessionStorage.clear()
})

describe('unsaved drafts', () => {
  it('keeps and gives back what was stored', () => {
    rememberUnsaved('a', draft())

    expect(readUnsaved('a')).toEqual(draft())

    forgetUnsaved('a')

    expect(readUnsaved('a')).toBeUndefined()
  })

  it('tells subscribers when something changes, and not otherwise', () => {
    let calls = 0
    const unsubscribe = subscribeUnsaved(() => {
      calls += 1
    })

    rememberUnsaved('a', draft())
    forgetUnsaved('a')
    forgetUnsaved('a')

    unsubscribe()
    rememberUnsaved('a', draft())

    expect(calls).toEqual(2)
  })

  it('keeps the ten newest', () => {
    for (let index = 0; index < 12; index += 1) {
      rememberUnsaved(`k${index}`, draft({ text: `text ${index}` }))
    }

    expect(readUnsaved('k0')).toBeUndefined()
    expect(readUnsaved('k1')).toBeUndefined()
    expect(readUnsaved('k2')?.text).toEqual('text 2')
    expect(readUnsaved('k11')?.text).toEqual('text 11')
  })

  it('keeps ten drafts and ten notes, so one kind never pushes out the other', () => {
    const note = (index: number) => ({
      contact: 'ada@outside.com',
      mailbox: 'hello@acme.dev',
      message: 'Your session expired while you were writing.',
      note: `note ${index}`,
      noteUpdatedAt: null
    })

    rememberUnsavedNote('n-first', note(0))
    rememberUnsaved('d-first', draft({ text: 'first draft' }))

    for (let index = 0; index < 12; index += 1) {
      rememberUnsaved(`k${index}`, draft({ text: `text ${index}` }))
    }

    for (let index = 1; index <= 9; index += 1) {
      rememberUnsavedNote(`n${index}`, note(index))
    }

    const kept = {
      firstDraft: readUnsaved('d-first')?.text,
      firstNote: readUnsavedNote('n-first')?.note,
      lastNote: readUnsavedNote('n9')?.note
    }

    // An eleventh note pushes out the oldest note, not a draft.
    rememberUnsavedNote('n10', note(10))

    expect({
      afterEleventhNote: {
        firstNote: readUnsavedNote('n-first')?.note,
        newestDraft: readUnsaved('k11')?.text,
        oldestDraft: readUnsaved('k2')?.text
      },
      kept
    }).toEqual({
      afterEleventhNote: {
        firstNote: undefined,
        newestDraft: 'text 11',
        oldestDraft: 'text 2'
      },
      kept: { firstDraft: undefined, firstNote: 'note 0', lastNote: 'note 9' }
    })

    for (const key of ['d-first', 'n-first', 'n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7', 'n8', 'n9', 'n10']) {
      forgetUnsaved(key)
    }
  })

  it('writes to sessionStorage and reads from it when the page starts again', () => {
    rememberUnsaved('a', draft({ text: 'Kept over a reload' }))

    const stored = window.sessionStorage.getItem(storageKey) ?? ''

    expect(stored).toContain('Kept over a reload')

    forgetUnsaved('a')

    expect(readUnsaved('a')).toBeUndefined()

    window.sessionStorage.setItem(storageKey, stored)
    loadUnsaved()

    expect(readUnsaved('a')?.text).toEqual('Kept over a reload')
  })

  it('stores no attachments', () => {
    rememberUnsaved(
      'a',
      Object.assign(draft(), {
        attachments: [{ filename: 'secret.pdf', id: 'x1' }]
      })
    )

    expect(window.sessionStorage.getItem(storageKey)).not.toContain('secret.pdf')
  })

  it('ignores stored data that is not what it wrote', () => {
    window.sessionStorage.setItem(storageKey, '{not json')
    loadUnsaved()

    window.sessionStorage.setItem(storageKey, JSON.stringify([{ key: 1 }, 'x']))
    loadUnsaved()

    expect(readUnsaved('a')).toBeUndefined()
  })

  it('keeps working in memory when sessionStorage cannot be used, and says so', () => {
    const original = Object.getOwnPropertyDescriptor(window, 'sessionStorage')

    Object.defineProperty(window, 'sessionStorage', {
      configurable: true,
      get() {
        throw new Error('Storage is blocked.')
      }
    })

    try {
      rememberUnsaved('a', draft())

      expect(readUnsaved('a')?.text).toEqual('Hello')
      expect(hasUnsavedText({ needsLeavePrompt: true })).toEqual(true)
    } finally {
      if (original !== undefined) {
        Object.defineProperty(window, 'sessionStorage', original)
      }
    }

    forgetUnsaved('a')

    expect(hasUnsavedText({ needsLeavePrompt: true })).toEqual(false)
  })

  it('keeps the note of a contact beside drafts, also over a reload', () => {
    const note = {
      contact: 'ada@outside.com',
      mailbox: 'hello@acme.dev',
      message: 'Your session expired while you were writing.',
      note: 'Call in May.',
      noteUpdatedAt: '2026-11-20T10:00:00.000Z'
    }

    rememberUnsavedNote('x', note)
    rememberUnsaved('a', draft())

    const stored = window.sessionStorage.getItem(storageKey) ?? ''

    forgetUnsaved('x')
    forgetUnsaved('a')
    window.sessionStorage.setItem(storageKey, stored)
    loadUnsaved()

    expect({
      draft: readUnsaved('a'),
      draftAsNote: readUnsavedNote('a'),
      note: readUnsavedNote('x'),
      noteAsDraft: readUnsaved('x')
    }).toEqual({ draft: draft(), draftAsNote: undefined, note, noteAsDraft: undefined })
  })

  it('does not ask to stay on the page when the text is safe in sessionStorage', () => {
    rememberUnsaved('a', draft())

    expect(hasUnsavedText({ needsLeavePrompt: true })).toEqual(false)
    expect(hasUnsavedText({ needsLeavePrompt: false })).toEqual(true)
  })
})
