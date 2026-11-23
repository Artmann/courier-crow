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

type StoredEntry = UnsavedDraft & { key: string }

const capacity = 10
const storageKey = 'mailbox:unsaved'

// Kept in memory and in sessionStorage, so a reload does not lose it. The
// oldest entry goes when there are more than ten. Entries are replaced, never
// changed, so what a subscriber reads stays the same until it changes.
const unsaved = new Map<string, UnsavedDraft>()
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
    const entries: StoredEntry[] = [...unsaved].map(([key, draft]) => ({
      ...draft,
      key
    }))

    window.sessionStorage.setItem(storageKey, JSON.stringify(entries))
    isPersisted = true
  } catch {
    isPersisted = false
  }
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function readEntry(value: unknown): StoredEntry | null {
  if (typeof value !== 'object' || value === null) {
    return null
  }

  const { cc, draftId, from, isConflict, key, message, replyToMessageId, subject, text, to } =
    value as Record<string, unknown>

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
    cc,
    draftId,
    from,
    isConflict,
    key,
    message,
    replyToMessageId,
    subject,
    text,
    to
  }
}

// Reads what an earlier page left in sessionStorage. Runs when the page starts.
export function loadUnsaved() {
  try {
    const stored: unknown = JSON.parse(
      window.sessionStorage.getItem(storageKey) ?? '[]'
    )

    if (Array.isArray(stored)) {
      for (const value of stored.slice(-capacity)) {
        const entry = readEntry(value)

        if (entry !== null) {
          const { key, ...draft } = entry

          unsaved.set(key, draft)
        }
      }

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

export function readUnsaved(key: string): UnsavedDraft | undefined {
  return unsaved.get(key)
}

export function rememberUnsaved(key: string, draft: UnsavedDraft) {
  // Written out field by field: nothing else is kept, whatever the caller
  // passed along.
  const entry: UnsavedDraft = {
    cc: draft.cc,
    draftId: draft.draftId,
    from: draft.from,
    isConflict: draft.isConflict,
    message: draft.message,
    replyToMessageId: draft.replyToMessageId,
    subject: draft.subject,
    text: draft.text,
    to: draft.to
  }

  unsaved.delete(key)
  unsaved.set(key, entry)

  for (const oldest of unsaved.keys()) {
    if (unsaved.size <= capacity) {
      break
    }

    unsaved.delete(oldest)
  }

  persist()
  notify()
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
  return useSyncExternalStore(subscribeUnsaved, () => unsaved.get(key))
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
