import { useEffect, useRef, useState } from 'react'

import { updateContact } from '../api/actions'
import { ApiError, isSessionReloading, onBeforeSessionReload } from '../api/client'
import type { Contact } from '../api/types'
import type { SaverStatus } from '../threads/draft-saver'
import {
  forgetUnsaved,
  readUnsavedNote,
  rememberUnsavedNote,
  useUnsavedNote
} from '../threads/unsaved-drafts'
import { NoteSaver } from './note-saver'

// A note is saved this long after the last keystroke.
const saveDelayInMilliseconds = 2000

export function noteRecoveryKey(mailbox: string, contact: string): string {
  return `note:${mailbox}:${contact.toLowerCase()}`
}

type UseNoteSessionOptions = {
  contact: string
  isReadOnly: boolean
  mailbox: string
  onSaved: (contact: Contact) => void
  // The note as it is stored, and when it was written.
  stored: string
  storedAt: string | null
}

// Keeps the note of a contact safe the way a draft is kept: it saves a short
// while after typing stops and when the field is left, saves a last time when
// the page goes away, and keeps the text when that last save fails or an
// expired session makes the page reload. Kept text opens in the field again,
// with a notice, and is saved at once.
export function useNoteSession({
  contact,
  isReadOnly,
  mailbox,
  onSaved,
  stored,
  storedAt
}: UseNoteSessionOptions) {
  const recoveryKey = noteRecoveryKey(mailbox, contact)
  const [recovered] = useState(() => (isReadOnly ? undefined : readUnsavedNote(recoveryKey)))
  const stillUnsaved = useUnsavedNote(recoveryKey)
  const [note, setNote] = useState(recovered?.note ?? stored)
  const [status, setStatus] = useState<{ message: string | null; value: SaverStatus }>({
    message: null,
    value: 'idle'
  })
  // The version of the note the text in the field is written over: kept
  // text keeps the one it was written over, so it never overwrites a change
  // made since without a word.
  const seen = useRef(recovered === undefined ? storedAt : recovered.noteUpdatedAt)
  const [saver] = useState(
    () =>
      new NoteSaver({
        delayInMilliseconds: saveDelayInMilliseconds,
        initial: stored,
        onStatus: (value, message) => {
          setStatus({ message: message ?? null, value })

          // The text is on the server now, so it is not kept anywhere else.
          if (value === 'saved') {
            forgetUnsaved(recoveryKey)
          }
        },
        save: async (text) => {
          try {
            const updated = await updateContact(mailbox, contact, {
              note: text,
              noteUpdatedAt: seen.current
            })

            seen.current = updated.noteUpdatedAt
            onSaved(updated)
          } catch (error) {
            // Someone else changed the note: the text stays in the field for
            // copying and the message stays, but nothing more is sent and
            // the text is not kept for later, so a reload shows their
            // version.
            if (error instanceof ApiError && error.status === 409) {
              saver.markConflicted()
              forgetUnsaved(recoveryKey)
            }

            throw error
          }
        }
      })
  )

  useEffect(() => {
    saver.activate()

    // Text that was kept is not on the server yet.
    if (recovered !== undefined) {
      void saver.save(recovered.note)
    }

    function keep(message: string) {
      rememberUnsavedNote(recoveryKey, {
        contact,
        mailbox,
        message,
        note: saver.note,
        noteUpdatedAt: seen.current
      })
    }

    // An expired session reloads the page, and the page does not ask to stay:
    // the text is kept first, and comes back with the reload.
    const stopListening = onBeforeSessionReload(() => {
      if (saver.hasUnsavedChanges && !saver.isConflicted) {
        keep('Your session expired while you were writing.')
      }
    })

    // After a conflict the page says to reload, so a reload is not held up.
    function handleBeforeUnload(event: BeforeUnloadEvent) {
      if (isSessionReloading() || saver.isConflicted) {
        return
      }

      if (saver.hasUnsavedChanges) {
        void saver.save(saver.note)
        event.preventDefault()
      }
    }

    window.addEventListener('beforeunload', handleBeforeUnload)

    return () => {
      stopListening()
      window.removeEventListener('beforeunload', handleBeforeUnload)

      // The last save. If it fails the text is kept, and the page offers it
      // again.
      saver.disposeAndFlush().catch((error: unknown) => {
        if (error instanceof ApiError && error.status === 409) {
          return
        }

        keep(error instanceof Error ? error.message : 'The note could not be saved. Try again.')
      })
    }
    // Everything read here is fixed for the life of the field.
  }, [contact, mailbox, recovered, recoveryKey, saver])

  // A note read again (someone else saved theirs) goes into the field when
  // nothing typed here is waiting to be saved. It runs after the effect
  // above, so kept text that is being saved is never replaced.
  useEffect(() => {
    if (storedAt !== seen.current && saver.adopt(stored)) {
      seen.current = storedAt
      setNote(stored)
    }
  }, [saver, stored, storedAt])

  return {
    change: (text: string) => {
      setNote(text)
      saver.change(text)
    },
    leave: () => {
      void saver.save(note)
    },
    note,
    // Why the kept text was not saved, while it is still not saved.
    recoveredMessage:
      recovered !== undefined && stillUnsaved !== undefined ? stillUnsaved.message : null,
    status
  }
}
