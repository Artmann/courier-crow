import {
  fillPlaceholders,
  findPlaceholders,
  firstNameOf,
  outreachLimits,
  unfilledPlaceholderMessage
} from '@couriercrow/core/mail-rules'
import { Button, Dialog, Input } from '@couriercrow/ui'
import { useQueryClient } from '@tanstack/react-query'
import { FileText } from 'lucide-react'
import type { ChangeEvent, KeyboardEvent } from 'react'
import { useEffect, useRef, useState } from 'react'
import { Controller, useForm, useWatch } from 'react-hook-form'

import { discardDraft, sendDraft, type UploadFile } from '../api/actions'
import { ApiError } from '../api/client'
import { contactQuery, meQuery, useOutreachToday } from '../api/queries'
import type { Attachment, OutgoingMessage, Snippet } from '../api/types'
import { SnippetPicker } from '../snippets/snippet-picker'
import { AttachmentPicker } from './attachment-picker'
import { commitRecipients } from './compose-helpers'
import { DiscardDraftDialog } from './discard-draft-dialog'
import type { SaverStatus } from './draft-saver'
import { PlaceholderTextarea } from './placeholder-textarea'
import { RecipientField } from './recipient-field'
import { SnippetNamePrompt } from './snippet-name-prompt'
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

// Where a picked snippet goes: at the cursor, or in place of the "/" that
// opened the list.
type PickerState = {
  cursor: number
  slashAt: number | null
}

// A snippet that went in with {{firstName}} or {{name}} left, and where.
type NamePrompt = {
  inserted: string
  start: number
}

const namePlaceholderPattern = /^\{\{\s*(firstName|name)\s*\}\}$/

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
  const [namePrompt, setNamePrompt] = useState<NamePrompt | null>(null)
  const [picker, setPicker] = useState<PickerState | null>(null)
  const [unfilledPlaceholder, setUnfilledPlaceholder] = useState<string | null>(null)
  const queryClient = useQueryClient()

  // Set while a send is under way. A state update is too late to stop a second
  // click or key repeat in the same moment.
  const isSendingReference = useRef(false)
  const pendingReference = useRef(pending)
  const textarea = useRef<HTMLTextAreaElement | null>(null)
  const previousText = useRef(initialValues.text)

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
  const textField = form.register('text')
  const hasPlaceholders = findPlaceholders(currentText).length > 0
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

  function closePicker() {
    const cursor = picker?.cursor ?? null

    setPicker(null)

    // Back to where the person was writing.
    requestAnimationFrame(() => {
      const element = textarea.current

      if (element !== null) {
        element.focus()

        if (cursor !== null) {
          element.setSelectionRange(cursor, cursor)
        }
      }
    })
  }

  function openPicker(slashAt: number | null) {
    const element = textarea.current
    const text = form.getValues('text')
    const cursor = element?.selectionEnd ?? text.length

    setPicker({ cursor, slashAt })
  }

  // A "/" typed at the start of a line opens the snippets.
  function handleTextChange(event: ChangeEvent<HTMLTextAreaElement>) {
    const element = event.target
    const text = element.value
    const before = previousText.current
    const caret = element.selectionEnd

    previousText.current = text

    const isSlashTyped =
      element.selectionStart === caret &&
      caret > 0 &&
      text[caret - 1] === '/' &&
      text.length === before.length + 1 &&
      text.slice(0, caret - 1) + text.slice(caret) === before
    const isLineStart = caret === 1 || text[caret - 2] === '\n'

    if (isSlashTyped && isLineStart) {
      setPicker({ cursor: caret, slashAt: caret - 1 })
    }
  }

  // Puts the snippet where the cursor was, with the placeholders filled from
  // the first recipient and the person writing. What is unknown stays as
  // written.
  async function insertSnippet(snippet: Snippet) {
    if (picker === null) {
      return
    }

    const target = picker

    // Closed before anything is awaited, so a second Enter finds no list.
    setPicker(null)
    setNamePrompt(null)

    const recipient = commitRecipients(form.getValues('to'), pendingReference.current.to)
      .recipients[0]
    const [name, myName] = await Promise.all([
      recipient === undefined
        ? Promise.resolve(null)
        : queryClient
            .fetchQuery(contactQuery(form.getValues('from'), recipient))
            .then((details) => details.contact.name)
            .catch(() => null),
      queryClient
        .fetchQuery({ ...meQuery(), staleTime: Number.POSITIVE_INFINITY })
        .then((me) => me.name)
        .catch(() => null)
    ])
    const filled = fillPlaceholders(snippet.text, {
      firstName: firstNameOf(name),
      myName,
      name
    })
    const text = form.getValues('text')
    const replacesSlash = target.slashAt !== null && text[target.slashAt] === '/'
    const start = replacesSlash && target.slashAt !== null ? target.slashAt : target.cursor
    const end = replacesSlash ? start + 1 : target.cursor
    const next = text.slice(0, start) + filled + text.slice(end)
    // Without a known name, the person is asked for it; the question takes
    // the focus.
    const needsName = findPlaceholders(filled).some((placeholder) =>
      namePlaceholderPattern.test(placeholder.text)
    )

    previousText.current = next
    form.setValue('text', next, { shouldDirty: true })

    if (needsName) {
      setNamePrompt({ inserted: filled, start })
    } else {
      focusMessage(start + filled.length)
    }
  }

  // The answer to "What is their name?" fills {{firstName}} and {{name}} in
  // the snippet that was inserted, where it still is. Nothing is stored.
  function fillName(answer: string) {
    const prompt = namePrompt

    setNamePrompt(null)

    if (prompt === null) {
      return
    }

    const text = form.getValues('text')
    const isInPlace =
      text.slice(prompt.start, prompt.start + prompt.inserted.length) === prompt.inserted
    const at = isInPlace ? prompt.start : text.indexOf(prompt.inserted)

    if (at === -1 || answer.trim() === '') {
      focusMessage(null)

      return
    }

    const filled = fillPlaceholders(prompt.inserted, {
      firstName: firstNameOf(answer),
      myName: null,
      name: answer.trim()
    })
    const next = text.slice(0, at) + filled + text.slice(at + prompt.inserted.length)

    previousText.current = next
    form.setValue('text', next, { shouldDirty: true })
    focusMessage(at + filled.length)
  }

  function skipName() {
    const prompt = namePrompt

    setNamePrompt(null)
    focusMessage(prompt === null ? null : prompt.start + prompt.inserted.length)
  }

  // Back to the message, with the cursor at `cursor` when it is given.
  function focusMessage(cursor: number | null) {
    requestAnimationFrame(() => {
      const element = textarea.current

      if (element !== null) {
        element.focus()

        if (cursor !== null) {
          element.setSelectionRange(cursor, cursor)
        }
      }
    })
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

      {newAddressesToday >= outreachLimits.newAddressesNotice ? (
        <p
          className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100"
          role="note"
        >
          This mailbox has written to {newAddressesToday} new people today.
          Cloudflare's mail sending is not meant for bulk cold mail; many of these
          in a day can get sending suspended.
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

      <div className="flex flex-col gap-2">
        <PlaceholderTextarea
          aria-describedby={hasPlaceholders ? 'compose-placeholder-hint' : undefined}
          aria-label="Message"
          className="min-h-48"
          name={textField.name}
          onBlur={textField.onBlur}
          onChange={(event) => {
            void textField.onChange(event)
            handleTextChange(event)
          }}
          ref={(element) => {
            textField.ref(element)
            textarea.current = element
          }}
          text={currentText}
        />

        {hasPlaceholders ? (
          <p
            className="text-sm text-amber-800 dark:text-amber-300"
            id="compose-placeholder-hint"
          >
            Fill in the highlighted parts before sending.
          </p>
        ) : null}

        {namePrompt === null ? null : (
          <SnippetNamePrompt onFill={fillName} onSkip={skipName} />
        )}

        <div>
          <Button
            aria-expanded={picker !== null}
            onClick={() => {
              if (picker === null) {
                openPicker(null)
              } else {
                closePicker()
              }
            }}
            variant="outline"
          >
            <FileText aria-hidden="true" className="size-4" />
            Snippets
          </Button>
        </div>

        {picker === null ? null : (
          <SnippetPicker
            address={currentFrom}
            onClose={closePicker}
            onPick={(snippet) => {
              void insertSnippet(snippet)
            }}
          />
        )}
      </div>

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
