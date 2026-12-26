import {
  findPlaceholders,
  outreachLimits,
  unfilledPlaceholderMessage
} from '@couriercrow/core/mail-rules'
import { Button, cn, Dialog } from '@couriercrow/ui'
import type { KeyboardEvent } from 'react'
import { useEffect, useRef, useState } from 'react'
import { Controller, useForm, useWatch } from 'react-hook-form'

import { discardDraft, sendDraft, type UploadFile } from '../api/actions'
import { ApiError } from '../api/client'
import { useOutreachToday } from '../api/queries'
import type { Attachment, OutgoingMessage } from '../api/types'
import { AttachedFiles, AttachFilesButton } from './attachment-picker'
import { commitRecipients } from './compose-helpers'
import { DiscardDraftDialog } from './discard-draft-dialog'
import type { SaverStatus } from './draft-saver'
import { PlaceholderTextarea } from './placeholder-textarea'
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
  const [isDragging, setIsDragging] = useState(false)
  // A reply keeps its subject and rarely needs Cc, so it opens without them.
  const [showsAllFields, setShowsAllFields] = useState(initialValues.cc.length > 0)
  const [unfilledPlaceholder, setUnfilledPlaceholder] = useState<string | null>(null)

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
  const currentText = useWatch({ control: form.control, name: 'text' })
  const outreachToday = useOutreachToday(currentFrom)
  const newAddressesToday = outreachToday.data?.newAddressesToday ?? 0
  const showsCc = showsAllFields
  const showsSubject = !isFromFixed || showsAllFields
  const hasPlaceholders = findPlaceholders(currentText).length > 0
  // An untouched form leaves no draft behind.
  const keepsDraft = hasDraft || files.entries.length > 0 || currentText.trim() !== ''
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

  // A {{…}} left in the subject or the text is asked about first, unless the
  // person already said to send it anyway.
  async function submit(options: { isPlaceholderConfirmed?: boolean } = {}) {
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

      await form.handleSubmit(async (values) => {
        const placeholder = findPlaceholders(`${values.subject}\n${values.text}`)[0]

        if (placeholder !== undefined && options.isPlaceholderConfirmed !== true) {
          setUnfilledPlaceholder(placeholder.text)

          return
        }

        await send()
      })()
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
      className={cn(
        'flex flex-col rounded-[10px] bg-raised shadow-panel focus-within:shadow-panel-focus',
        isDragging && 'ring-2 ring-accent'
      )}
      noValidate
      onDragLeave={() => {
        setIsDragging(false)
      }}
      onDragOver={(event) => {
        event.preventDefault()
        setIsDragging(true)
      }}
      onDrop={(event) => {
        event.preventDefault()
        setIsDragging(false)
        files.add([...event.dataTransfer.files])
      }}
      onKeyDown={handleKeyDown}
      onSubmit={(event) => {
        event.preventDefault()
        void submit()
      }}
    >
      <div className="flex items-start border-b border-border">
        <div className="min-w-0 flex-1">{recipientField('to', 'To')}</div>

        {showsAllFields ? null : (
          <Button
            className="mx-1.5 px-2 text-muted-foreground md:my-1.5 md:min-h-7 md:px-2"
            onClick={() => {
              setShowsAllFields(true)
            }}
            variant="ghost"
          >
            {isFromFixed ? 'Cc, subject' : 'Cc'}
          </Button>
        )}
      </div>

      {showsCc ? (
        <div className="border-b border-border">{recipientField('cc', 'Cc')}</div>
      ) : null}

      {showsSubject ? (
        <div className="flex min-h-11 items-center gap-2 border-b border-border px-3.5 md:min-h-10">
          <label
            className="w-12 shrink-0 text-muted-foreground"
            htmlFor="compose-subject"
          >
            Subject
          </label>

          <input
            className="min-w-0 flex-1 bg-transparent text-base outline-none md:text-sm"
            id="compose-subject"
            type="text"
            {...form.register('subject')}
          />
        </div>
      ) : null}

      <PlaceholderTextarea
        aria-describedby={hasPlaceholders ? 'compose-placeholder-hint' : undefined}
        aria-label="Message"
        className={cn(
          'field-sizing-content max-h-[60dvh] resize-none rounded-none border-0 px-3.5 pt-3 pb-2 text-base leading-[22px] tracking-[-0.006em] focus-visible:ring-0 md:text-[14px]',
          isFromFixed ? 'min-h-24' : 'min-h-60'
        )}
        placeholder={isFromFixed ? 'Write your reply…' : 'Write your message…'}
        text={currentText}
        {...form.register('text')}
      />

      <div className="flex flex-col gap-2 px-3.5 empty:hidden">
        {hasPlaceholders ? (
          <p className="text-amber-800 dark:text-amber-300" id="compose-placeholder-hint">
            Fill in the highlighted parts before sending.
          </p>
        ) : null}

        <AttachedFiles
          entries={files.entries}
          limitError={files.limitError}
          onRemove={files.remove}
        />

        {newAddressesToday >= outreachLimits.newAddressesNotice ? (
          <p
            className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100"
            role="note"
          >
            This mailbox has written to {newAddressesToday} new people today.
            Cloudflare's mail sending is not meant for bulk cold mail; many of these
            in a day can get sending suspended.
          </p>
        ) : null}

        {isFromArchived ? (
          <p className="text-red-700 dark:text-red-300">
            {currentFrom} is archived. Add it back to mail.config.ts and deploy
            before sending from it.
          </p>
        ) : null}

        {sendError === null ? null : (
          <p className="text-red-700 dark:text-red-300" role="alert">
            {sendError}
          </p>
        )}

        {discardError === null ? null : (
          <p className="text-red-700 dark:text-red-300" role="alert">
            {discardError}
          </p>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-x-1 gap-y-1 py-2 pr-2 pl-3.5 text-xs text-muted-foreground">
        <label className="shrink-0 text-base md:text-xs" htmlFor="compose-from">
          From
        </label>

        <Controller
          control={form.control}
          name="from"
          render={({ field }) => (
            <select
              className="min-h-11 max-w-full min-w-0 truncate rounded-md bg-transparent text-base outline-none focus-visible:ring-2 focus-visible:ring-accent enabled:text-foreground disabled:appearance-none disabled:opacity-100 md:min-h-7 md:text-xs"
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

        <p aria-live="polite" className="min-w-0 flex-1 pl-2" role="status">
          {isSending
            ? 'Sending…'
            : saveStatusText(saveStatus, saveMessage)}
        </p>

        <div className="ml-auto flex items-center gap-1">
          <AttachFilesButton onAdd={files.add} />

          <Button
            className="px-2 md:px-2"
            disabled={isSending || isDiscarding}
            onClick={requestDiscard}
            variant="ghost"
          >
            Discard
          </Button>

          <Button
            className="px-2 md:px-2"
            disabled={isDiscarding}
            onClick={() => void close()}
            variant="ghost"
          >
            {keepsDraft ? 'Save draft' : 'Close'}
          </Button>

          <Button
            className="ml-1"
            disabled={isSendDisabled || isDiscarding}
            title="⌘ Enter"
            type="submit"
          >
            Send
          </Button>
        </div>
      </div>

      <DiscardDraftDialog
        onCancel={() => {
          setIsConfirmingDiscard(false)
        }}
        onDiscard={() => void discard()}
        open={isConfirmingDiscard}
      />

      <Dialog
        description={unfilledPlaceholderMessage(unfilledPlaceholder ?? '')}
        onClose={() => {
          setUnfilledPlaceholder(null)
        }}
        open={unfilledPlaceholder !== null}
        title="Send with a placeholder?"
      >
        <Button
          onClick={() => {
            setUnfilledPlaceholder(null)
          }}
          variant="outline"
        >
          Keep editing
        </Button>

        <Button
          onClick={() => {
            setUnfilledPlaceholder(null)
            void submit({ isPlaceholderConfirmed: true })
          }}
        >
          Send anyway
        </Button>
      </Dialog>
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
