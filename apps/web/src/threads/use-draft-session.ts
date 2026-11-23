import { useEffect, useRef, useState } from 'react'
import type { UseFormReturn } from 'react-hook-form'

import { ApiError, isSessionReloading, onBeforeSessionReload } from '../api/client'
import type { Attachment, DraftBody } from '../api/types'
import { commitRecipients } from './compose-helpers'
import { DraftSaver, type SaverStatus } from './draft-saver'
import { forgetUnsaved, rememberUnsaved } from './unsaved-drafts'

type DraftValues = {
  cc: string[]
  from: string
  subject: string
  text: string
  to: string[]
}

type UseDraftSessionOptions = {
  delayInMilliseconds: number
  draftId: string | null
  form: UseFormReturn<DraftValues>
  // The attachments that are uploaded, as of now.
  getAttachments: () => Attachment[]
  // The text typed in the To and Cc inputs that is not a recipient yet.
  getPending: () => { cc: string; to: string }
  isRecovered: boolean
  onConflict: (message: string) => void
  onDraftCreated: ((id: string) => void) | undefined
  recoveryKey: string
  replyToMessageId: string | undefined
}

// Keeps the draft of a compose form on the server and what was typed safe: it
// saves on every change, saves a last time when the form goes away, and keeps
// the text when that last save fails or the session makes the page reload.
export function useDraftSession({
  delayInMilliseconds,
  draftId,
  form,
  getAttachments,
  getPending,
  isRecovered,
  onConflict,
  onDraftCreated,
  recoveryKey,
  replyToMessageId
}: UseDraftSessionOptions) {
  const [hasDraft, setHasDraft] = useState(draftId !== null)
  const [saveMessage, setSaveMessage] = useState<string | null>(null)
  const [saveStatus, setSaveStatus] = useState<SaverStatus>('idle')

  const reportedDraft = useRef(draftId)

  const [saver] = useState(
    () =>
      new DraftSaver({
        delayInMilliseconds,
        draftId,
        getAddress: () => form.getValues('from'),
        getBody: (): DraftBody => {
          const values = form.getValues()

          return {
            attachmentIds: getAttachments().map((item) => item.id),
            cc: values.cc,
            ...(replyToMessageId === undefined ? {} : { replyToMessageId }),
            subject: values.subject,
            text: values.text,
            to: values.to
          }
        },
        onConflict,
        onStatus: (status, message) => {
          setSaveStatus(status)
          setSaveMessage(message ?? null)
          setHasDraft(saver.draftId !== null)

          // The text is on the server now, so it is not kept anywhere else.
          if (status === 'saved') {
            forgetUnsaved(recoveryKey)
          }

          if (saver.draftId !== null && saver.draftId !== reportedDraft.current) {
            reportedDraft.current = saver.draftId
            onDraftCreated?.(saver.draftId)
          }
        }
      })
  )

  useEffect(() => {
    saver.activate()

    // Text that was recovered is not on the server yet.
    if (isRecovered) {
      saver.markChanged()
      void saver.flush().catch(() => undefined)
    }

    const subscription = form.watch((_values, { name }) => {
      if (name !== 'from') {
        saver.markChanged()
      }
    })

    // Keeps the text where a reload finds it again: used for the last save
    // that failed and for the reload an expired session asks for.
    function keep(message: string, isConflict: boolean) {
      const values = form.getValues()

      rememberUnsaved(recoveryKey, {
        cc: values.cc,
        draftId: saver.draftId,
        from: values.from,
        isConflict,
        message,
        replyToMessageId,
        subject: values.subject,
        text: values.text,
        to: values.to
      })
    }

    // An expired session reloads the page, and the page does not ask to stay:
    // the text is kept first, and comes back with the reload.
    const stopListening = onBeforeSessionReload(() => {
      if (saver.hasUnsavedChanges) {
        keep('Your session expired while you were writing.', false)
      }
    })

    function handleBeforeUnload(event: BeforeUnloadEvent) {
      if (isSessionReloading()) {
        return
      }

      if (saver.hasUnsavedChanges) {
        void saver.flush().catch(() => undefined)
        event.preventDefault()
      }
    }

    window.addEventListener('beforeunload', handleBeforeUnload)

    return () => {
      subscription.unsubscribe()
      stopListening()
      window.removeEventListener('beforeunload', handleBeforeUnload)

      // An address that was typed but not confirmed is part of the draft.
      for (const name of ['cc', 'to'] as const) {
        const typed = commitRecipients(form.getValues(name), getPending()[name])

        if (typed.recipients.length !== form.getValues(name).length) {
          form.setValue(name, typed.recipients)
          saver.markChanged()
        }
      }

      // The last save. If it fails the text is kept, and the page offers it
      // again.
      saver.disposeAndFlush().catch((error: unknown) => {
        keep(
          error instanceof Error
            ? error.message
            : 'The draft could not be saved. Try again.',
          error instanceof ApiError && error.status === 409
        )
      })
    }
    // Everything else read here is stable: refs, the saver and the form.
  }, [form, recoveryKey, saver])

  return { hasDraft, saveMessage, saveStatus, saver }
}
