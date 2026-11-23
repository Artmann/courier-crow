import { Button, Input, Textarea } from '@mailbox/ui'
import type { KeyboardEvent } from 'react'
import { useEffect, useRef, useState } from 'react'
import { Controller, useForm, useWatch } from 'react-hook-form'

import { discardDraft, sendDraft, type UploadFile } from '../api/actions'
import { ApiError } from '../api/client'
import type { Attachment, OutgoingMessage } from '../api/types'
import { AttachmentPicker } from './attachment-picker'
import { commitRecipients } from './compose-helpers'
import { DiscardDraftDialog } from './discard-draft-dialog'
import type { SaverStatus } from './draft-saver'
import { RecipientField } from './recipient-field'
import { forgetUnsaved } from './unsaved-drafts'
import { useAttachments } from './use-attachments'
import { useDraftSession } from './use-draft-session'

type ComposeFormProps = {
  attachments?: Attachment[]
  // How long after the last change the draft is saved.
  delayInMilliseconds?: number
  draftId?: string | null
  // The mailbox the message is sent from at first.
  from: string
  initialValues: {
    cc: string[]
    subject: string
    text: string
    to: string[]
  }
  // A reply is always sent from the mailbox of its thread.
  isFromFixed: boolean
  // The text comes from a save that failed, so it is saved again at once.
  isRecovered?: boolean
  // The mailboxes the person can send from.
  mailboxes: string[]
  onClose: () => void
  // The draft was sent by someone else, or is gone.
  onConflict: (message: string) => void
  // The draft is deleted, or there never was one.
  onDiscarded: () => void
  // The draft exists on the server now.
  onDraftCreated?: (id: string) => void
  onSent: (result: OutgoingMessage) => void
  // Where to keep what was typed when the last save fails as the form goes
  // away. The page reads it again from there.
  recoveryKey: string
  replyToMessageId?: string | undefined
  uploadFile?: UploadFile
}

type ComposeValues = {
  cc: string[]
  from: string
  subject: string
  text: string
  to: string[]
}

type Pending = {
  cc: string
  to: string
}

type RecipientName = 'cc' | 'to'

const defaultDelayInMilliseconds = 2000

const selectClassName =
  'min-h-11 w-full rounded-md border border-border bg-surface px-3 text-base text-foreground outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-70 md:min-h-9 md:text-sm'

export function ComposeForm({
  attachments = [],
  delayInMilliseconds = defaultDelayInMilliseconds,
  draftId = null,
  from,
  initialValues,
  isFromFixed,
  isRecovered = false,
  mailboxes,
  onClose,
  onConflict,
  onDiscarded,
  onDraftCreated,
  onSent,
  recoveryKey,
  replyToMessageId,
  uploadFile
}: ComposeFormProps) {
  const form = useForm<ComposeValues>({
    defaultValues: {
      cc: initialValues.cc,
      from,
      subject: initialValues.subject,
      text: initialValues.text,
      to: initialValues.to
    }
  })

  const [discardError, setDiscardError] = useState<string | null>(null)
  const [isConfirmingDiscard, setIsConfirmingDiscard] = useState(false)
  const [isDiscarding, setIsDiscarding] = useState(false)
  const [isSending, setIsSending] = useState(false)
  const [pending, setPending] = useState<Pending>({ cc: '', to: '' })
  const [recipientErrors, setRecipientErrors] = useState<
    Partial<Record<RecipientName, string | null>>
  >({})
  const [sendError, setSendError] = useState<string | null>(null)

  // Set while a send is under way. A state update is too late to stop a second
  // click or key repeat in the same moment.
  const isSendingReference = useRef(false)
  const pendingReference = useRef(pending)

  pendingReference.current = pending

  const { hasDraft, saveMessage, saveStatus, saver } = useDraftSession({
    delayInMilliseconds,
    draftId,
    form,
    getAttachments: () => files.attachments(),
    getPending: () => pendingReference.current,
    isRecovered,
    onConflict,
    onDraftCreated,
    recoveryKey,
    replyToMessageId
  })

  const files = useAttachments({
    attachments,
    getAddress: () => form.getValues('from'),
    onChanged: () => {
      saver.markChanged()
    },
    uploadFile
  })

  useEffect(() => {
    form.setFocus(initialValues.to.length > 0 ? 'text' : 'to')
    // Only when the form opens.
  }, [])

  // The From mailbox can be archived, or taken away, while the form is open.
  // The select keeps showing it, and nothing is sent from it.
  const currentFrom = useWatch({ control: form.control, name: 'from' })
  const isFromArchived = !mailboxes.includes(currentFrom)
  const isFromLocked = isFromFixed || hasDraft || files.entries.length > 0
  const isSendDisabled =
    isSending || files.isUploading || saveStatus === 'saving' || isFromArchived

  // Turns what is typed in the To or Cc input into recipients. False when
  // some of it is not an address.
  function commitPending(name: RecipientName): boolean {
    const result = commitRecipients(form.getValues(name), pending[name])

    if (result.recipients.length !== form.getValues(name).length) {
      form.setValue(name, result.recipients, { shouldValidate: true })
    }

    setPending((current) => ({ ...current, [name]: result.text }))
    setRecipientErrors((current) => ({ ...current, [name]: result.error }))

    return result.error === null
  }

  async function send() {
    setSendError(null)
    setIsSending(true)

    try {
      let id: string

      try {
        id = await saver.flush()
      } catch (error) {
        // A conflict is already reported by the saver.
        if (!(error instanceof ApiError && error.status === 409)) {
          setSendError(errorMessage(error))
        }

        return
      }

      try {
        const result = await sendDraft(id)

        forgetUnsaved(recoveryKey)
        onSent(result)
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) {
          onConflict(error.message)
        } else {
          setSendError(errorMessage(error))
        }
      }
    } finally {
      setIsSending(false)
    }
  }

  async function submit() {
    if (isSendingReference.current) {
      return
    }

    isSendingReference.current = true

    try {
      const isToValid = commitPending('to')
      const isCcValid = commitPending('cc')

      if (!isToValid || !isCcValid) {
        return
      }

      await form.handleSubmit(send)()
    } finally {
      isSendingReference.current = false
    }
  }

  async function close() {
    if (!commitPending('to') || !commitPending('cc')) {
      return
    }

    if (saver.hasUnsavedChanges) {
      try {
        await saver.flush()
      } catch {
        // The saver shows why. The form stays open so nothing is lost.
        return
      }
    }

    onClose()
  }

  // Stops saving, then deletes the draft if there is one. A draft that is
  // gone already counts as discarded.
  async function discard() {
    setIsConfirmingDiscard(false)
    setDiscardError(null)
    setIsDiscarding(true)

    try {
      const id = await saver.discard()

      if (id !== null) {
        await discardDraft(id)
      }
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 404)) {
        saver.resume()
        setIsDiscarding(false)

        if (error instanceof ApiError && error.status === 409) {
          onConflict(error.message)
        } else {
          setDiscardError(
            error instanceof Error
              ? error.message
              : 'The draft could not be discarded. Try again.'
          )
        }

        return
      }
    }

    forgetUnsaved(recoveryKey)
    onDiscarded()
  }

  // A draft with text or attachments is discarded only after a question.
  function requestDiscard() {
    if (form.getValues('text').trim() !== '' || files.entries.length > 0) {
      setIsConfirmingDiscard(true)

      return
    }

    void discard()
  }

  function handleKeyDown(event: KeyboardEvent<HTMLFormElement>) {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()

      if (!isSendDisabled) {
        void submit()
      }
    }
  }

  function recipientField(name: RecipientName, label: string) {
    return (
      <Controller
        control={form.control}
        name={name}
        render={({ field, fieldState }) => (
          <RecipientField
            error={recipientErrors[name] ?? fieldState.error?.message ?? null}
            inputRef={field.ref}
            label={label}
            onCommit={(result) => {
              // Leaving the field with nothing to add is not a change.
              if (
                result.recipients.length !== field.value.length ||
                result.recipients.some(
                  (recipient, index) => recipient !== field.value[index]
                )
              ) {
                field.onChange(result.recipients)
              }

              setPending((current) => ({ ...current, [name]: result.text }))
              setRecipientErrors((current) => ({
                ...current,
                [name]: result.error
              }))
            }}
            onTextChange={(text) => {
              setPending((current) => ({ ...current, [name]: text }))
              setRecipientErrors((current) => ({ ...current, [name]: null }))
            }}
            recipients={field.value}
            text={pending[name]}
          />
        )}
        rules={
          name === 'to'
            ? {
                validate: (value) =>
                  value.length > 0 ||
                  'Add at least one recipient before sending.'
              }
            : {}
        }
      />
    )
  }

  return (
    <form
      aria-label="New message"
      className="flex flex-col gap-3"
      noValidate
      onKeyDown={handleKeyDown}
      onSubmit={(event) => {
        event.preventDefault()
        void submit()
      }}
    >
      <div className="flex items-start gap-2">
        <label
          className="w-16 shrink-0 pt-3 text-sm text-muted-foreground md:pt-2"
          htmlFor="compose-from"
        >
          From
        </label>

        <Controller
          control={form.control}
          name="from"
          render={({ field }) => (
            <select
              className={selectClassName}
              disabled={isFromLocked}
              id="compose-from"
              name={field.name}
              onBlur={field.onBlur}
              onChange={field.onChange}
              ref={field.ref}
              value={field.value}
            >
              {isFromArchived ? (
                <option value={currentFrom}>{currentFrom} (archived)</option>
              ) : null}

              {mailboxes.map((address) => (
                <option key={address} value={address}>
                  {address}
                </option>
              ))}
            </select>
          )}
        />
      </div>

      {isFromArchived ? (
        <p className="text-sm text-red-700 dark:text-red-300">
          {currentFrom} is archived. Add it back to mail.config.ts and deploy
          before sending from it.
        </p>
      ) : null}

      {recipientField('to', 'To')}
      {recipientField('cc', 'Cc')}

      <div className="flex items-start gap-2">
        <label
          className="w-16 shrink-0 pt-3 text-sm text-muted-foreground md:pt-2"
          htmlFor="compose-subject"
        >
          Subject
        </label>

        <Input id="compose-subject" {...form.register('subject')} />
      </div>

      <Textarea
        aria-label="Message"
        className="min-h-48"
        {...form.register('text')}
      />

      <AttachmentPicker
        entries={files.entries}
        limitError={files.limitError}
        onAdd={files.add}
        onRemove={files.remove}
      />

      {sendError === null ? null : (
        <p className="text-sm text-red-700 dark:text-red-300" role="alert">
          {sendError}
        </p>
      )}

      {discardError === null ? null : (
        <p className="text-sm text-red-700 dark:text-red-300" role="alert">
          {discardError}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button disabled={isSendDisabled || isDiscarding} type="submit">
          Send
        </Button>

        <Button
          disabled={isDiscarding}
          onClick={() => void close()}
          variant="outline"
        >
          Close
        </Button>

        <Button
          disabled={isSending || isDiscarding}
          onClick={requestDiscard}
          variant="outline"
        >
          Discard
        </Button>

        <p
          aria-live="polite"
          className="min-w-0 flex-1 text-sm text-muted-foreground"
          role="status"
        >
          {isSending
            ? 'Sending…'
            : saveStatusText(saveStatus, saveMessage)}
        </p>
      </div>

      <DiscardDraftDialog
        onCancel={() => {
          setIsConfirmingDiscard(false)
        }}
        onDiscard={() => void discard()}
        open={isConfirmingDiscard}
      />
    </form>
  )
}

function errorMessage(error: unknown): string {
  return error instanceof Error
    ? error.message
    : 'The message could not be sent. Try again.'
}

function saveStatusText(status: SaverStatus, message: string | null): string {
  if (status === 'saving') {
    return 'Saving…'
  }

  if (status === 'saved') {
    return 'Saved'
  }

  if (status === 'error') {
    return `Not saved. ${message ?? 'Try again.'}`
  }

  return ''
}
