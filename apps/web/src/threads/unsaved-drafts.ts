import { useSyncExternalStore } from 'react'

// What a compose form held when its last save failed. Only text fields: no
// attachments, which stay with the draft on the server.
export type UnsavedDraft = {
  cc: string[]
  draftId: string | null
  // The mailbox the draft belongs to.
  from: string
  // The save failed with a conflict: the draft was sent or is gone, so the text
  // opens as a new draft.
  isConflict: boolean
  // Why the save failed, as the API or the network said it.
  message: string
  replyToMessageId: string | undefined
  subject: string
  text: string
  to: string[]
}

// The note of a contact whose last save failed, or that an expired session
// interrupted.
export type UnsavedNote = {
  contact: string
  mailbox: string
  // Why the save failed, as the API or the network said it.
  message: string
  note: string
  // The version of the note the text was written over.
  noteUpdatedAt: string | null
}

type Entry = { draft: UnsavedDraft; kind: 'draft' } | { kind: 'note'; note: UnsavedNote }

// A draft is stored as it always was; a note says what it is.
type StoredEntry = (UnsavedDraft & { key: string }) | (UnsavedNote & { key: string; kind: 'note' })

// The most entries of each kind: ten drafts and ten notes, so many of one kind
// never push out the other.
const capacity = 10
const storageKey = 'mailbox:unsaved'

// Kept in memory and in sessionStorage, so a reload does not lose it. The
// oldest entry of a kind goes when there are more than ten of that kind.
// Entries are replaced, never changed, so what a subscriber reads stays the
// same until it changes.
const unsaved = new Map<string, Entry>()
const listeners = new Set<() => void>()

// False when the last write to sessionStorage failed.
let isPersisted = true

function notify() {
  for (const listener of listeners) {
    listener()
  }
}

function persist() {
  try {
    const entries: StoredEntry[] = [...unsaved].map(([key, entry]) =>
      entry.kind === 'draft' ? { ...entry.draft, key } : { ...entry.note, key, kind: 'note' }
    )

    window.sessionStorage.setItem(storageKey, JSON.stringify(entries))
    isPersisted = true
  } catch {
    isPersisted = false
  }
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function readEntry(value: unknown): { entry: Entry; key: string } | null {
  if (typeof value !== 'object' || value === null) {
    return null
  }

  const fields = value as Record<string, unknown>

  if (fields['kind'] === 'note') {
    const { contact, key, mailbox, message, note, noteUpdatedAt } = fields

    if (
      typeof contact !== 'string' ||
      typeof key !== 'string' ||
      typeof mailbox !== 'string' ||
      typeof message !== 'string' ||
      typeof note !== 'string' ||
      (noteUpdatedAt !== null && typeof noteUpdatedAt !== 'string')
    ) {
      return null
    }

    return {
      entry: { kind: 'note', note: { contact, mailbox, message, note, noteUpdatedAt } },
      key
    }
  }

  const { cc, draftId, from, isConflict, key, message, replyToMessageId, subject, text, to } =
    fields

  if (
    typeof key !== 'string' ||
    typeof from !== 'string' ||
    typeof isConflict !== 'boolean' ||
    typeof message !== 'string' ||
    typeof subject !== 'string' ||
    typeof text !== 'string' ||
    !isStringList(cc) ||
    !isStringList(to) ||
    (draftId !== null && typeof draftId !== 'string') ||
    (replyToMessageId !== undefined && typeof replyToMessageId !== 'string')
  ) {
    return null
  }

  return {
    entry: {
      draft: { cc, draftId, from, isConflict, message, replyToMessageId, subject, text, to },
      kind: 'draft'
    },
    key
  }
}

// Leaves at most `capacity` entries of each kind, the newest.
function trim() {
  for (const kind of ['draft', 'note'] as const) {
    const keys = [...unsaved].filter(([, entry]) => entry.kind === kind).map(([key]) => key)

    for (const oldest of keys.slice(0, Math.max(0, keys.length - capacity))) {
      unsaved.delete(oldest)
    }
  }
}

function store(key: string, entry: Entry) {
  unsaved.delete(key)
  unsaved.set(key, entry)
  trim()
  persist()
  notify()
}

// Reads what an earlier page left in sessionStorage. Runs when the page starts.
export function loadUnsaved() {
  try {
    const stored: unknown = JSON.parse(
      window.sessionStorage.getItem(storageKey) ?? '[]'
    )

    if (Array.isArray(stored)) {
      for (const value of stored.slice(-2 * capacity)) {
        const read = readEntry(value)

        if (read !== null) {
          unsaved.set(read.key, read.entry)
        }
      }

      trim()
      notify()
    }
  } catch {
    // Nothing usable was stored.
  }
}

export function forgetUnsaved(key: string) {
  if (unsaved.delete(key)) {
    persist()
    notify()
  }
}

// Whether text is waiting. With needsLeavePrompt, only when it is held in
// memory alone, so that leaving the page would lose it.
export function hasUnsavedText(
  options: { needsLeavePrompt: boolean } = { needsLeavePrompt: false }
): boolean {
  return unsaved.size > 0 && (!options.needsLeavePrompt || !isPersisted)
}

function draftOf(entry: Entry | undefined): UnsavedDraft | undefined {
  return entry?.kind === 'draft' ? entry.draft : undefined
}

function noteOf(entry: Entry | undefined): UnsavedNote | undefined {
  return entry?.kind === 'note' ? entry.note : undefined
}

export function readUnsaved(key: string): UnsavedDraft | undefined {
  return draftOf(unsaved.get(key))
}

export function readUnsavedNote(key: string): UnsavedNote | undefined {
  return noteOf(unsaved.get(key))
}

export function rememberUnsaved(key: string, draft: UnsavedDraft) {
  // Written out field by field: nothing else is kept, whatever the caller
  // passed along.
  store(key, {
    draft: {
      cc: draft.cc,
      draftId: draft.draftId,
      from: draft.from,
      isConflict: draft.isConflict,
      message: draft.message,
      replyToMessageId: draft.replyToMessageId,
      subject: draft.subject,
      text: draft.text,
      to: draft.to
    },
    kind: 'draft'
  })
}

export function rememberUnsavedNote(key: string, note: UnsavedNote) {
  store(key, {
    kind: 'note',
    note: {
      contact: note.contact,
      mailbox: note.mailbox,
      message: note.message,
      note: note.note,
      noteUpdatedAt: note.noteUpdatedAt
    }
  })
}

export function subscribeUnsaved(listener: () => void): () => void {
  listeners.add(listener)

  return () => {
    listeners.delete(listener)
  }
}

// The stored text for a key, kept up to date: the notice and the buttons that
// depend on it appear as soon as the text is stored.
export function useUnsaved(key: string): UnsavedDraft | undefined {
  return useSyncExternalStore(subscribeUnsaved, () => draftOf(unsaved.get(key)))
}

export function useUnsavedNote(key: string): UnsavedNote | undefined {
  return useSyncExternalStore(subscribeUnsaved, () => noteOf(unsaved.get(key)))
}

// Text held in memory only is lost when the page closes, so the browser is
// asked to keep the page open.
if (typeof window !== 'undefined') {
  loadUnsaved()

  window.addEventListener('beforeunload', (event) => {
    if (hasUnsavedText({ needsLeavePrompt: true })) {
      event.preventDefault()
    }
  })
}
