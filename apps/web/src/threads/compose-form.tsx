import { Button, cn, Input, Textarea } from '@mailbox/ui'
import { Paperclip, X } from 'lucide-react'
import type { DragEvent, KeyboardEvent } from 'react'
import { useEffect, useRef, useState } from 'react'
import { Controller, useForm } from 'react-hook-form'

import { sendDraft, uploadAttachment, type UploadFile } from '../api/actions'
import { ApiError } from '../api/client'
import type { Attachment, DraftBody, OutgoingMessage } from '../api/types'
import {
  attachmentLimitMessage,
  commitRecipients,
  formatSize
} from './compose-helpers'
import { DraftSaver, type SaverStatus } from './draft-saver'
import { RecipientField } from './recipient-field'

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
  // The mailboxes the person can send from.
  mailboxes: string[]
  onClose: () => void
  // The draft was sent by someone else, or is gone.
  onConflict: (message: string) => void
  onSent: (result: OutgoingMessage) => void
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

// A file that is uploading, uploaded or failed. "attachment" is set once the
// upload is done.
type UploadEntry = {
  attachment: Attachment | null
  error: string | null
  filename: string
  key: string
  progress: number
  sizeInBytes: number
}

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
  mailboxes,
  onClose,
  onConflict,
  onSent,
  replyToMessageId,
  uploadFile = uploadAttachment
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

  const [dragging, setDragging] = useState(false)
  const [entries, setEntries] = useState<UploadEntry[]>(() =>
    attachments.map((attachment) => ({
      attachment,
      error: null,
      filename: attachment.filename,
      key: attachment.id,
      progress: 1,
      sizeInBytes: attachment.sizeInBytes
    }))
  )
  const [hasDraft, setHasDraft] = useState(draftId !== null)
  const [isSending, setIsSending] = useState(false)
  const [limitError, setLimitError] = useState<string | null>(null)
  const [pending, setPending] = useState<Pending>({ cc: '', to: '' })
  const [recipientErrors, setRecipientErrors] = useState<
    Partial<Record<RecipientName, string | null>>
  >({})
  const [saveMessage, setSaveMessage] = useState<string | null>(null)
  const [saveStatus, setSaveStatus] = useState<SaverStatus>('idle')
  const [sendError, setSendError] = useState<string | null>(null)

  const entriesReference = useRef(entries)
  const nextKey = useRef(0)
  const pendingReference = useRef(pending)

  pendingReference.current = pending

  const [saver] = useState(
    () =>
      new DraftSaver({
        delayInMilliseconds,
        draftId,
        getAddress: () => form.getValues('from'),
        getBody: (): DraftBody => {
          const values = form.getValues()

          return {
            attachmentIds: entriesReference.current.flatMap((entry) =>
              entry.attachment === null ? [] : [entry.attachment.id]
            ),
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
        }
      })
  )

  // Saves the draft on every change, and does not drop what was typed when
  // the form goes away.
  useEffect(() => {
    saver.activate()

    const subscription = form.watch((_values, { name }) => {
      if (name !== 'from') {
        saver.markChanged()
      }
    })

    function handleBeforeUnload(event: BeforeUnloadEvent) {
      if (saver.hasUnsavedChanges) {
        void saver.flush().catch(() => undefined)
        event.preventDefault()
      }
    }

    window.addEventListener('beforeunload', handleBeforeUnload)

    return () => {
      subscription.unsubscribe()
      window.removeEventListener('beforeunload', handleBeforeUnload)

      for (const name of ['cc', 'to'] as const) {
        const typed = commitRecipients(
          form.getValues(name),
          pendingReference.current[name]
        )

        if (typed.recipients.length !== form.getValues(name).length) {
          form.setValue(name, typed.recipients)
          saver.markChanged()
        }
      }

      const hasChanges = saver.hasUnsavedChanges

      saver.dispose()

      if (hasChanges) {
        void saver.flush().catch(() => undefined)
      }
    }
  }, [form, saver])

  useEffect(() => {
    form.setFocus(initialValues.to.length > 0 ? 'text' : 'to')
    // Only when the form opens.
  }, [])

  const isUploading = entries.some(
    (entry) => entry.attachment === null && entry.error === null
  )
  const isFromLocked = isFromFixed || hasDraft || entries.length > 0
  const isSendDisabled = isSending || isUploading || saveStatus === 'saving'

  function updateEntries(change: (current: UploadEntry[]) => UploadEntry[]) {
    entriesReference.current = change(entriesReference.current)
    setEntries(entriesReference.current)
  }

  function addFiles(files: File[]) {
    if (files.length === 0) {
      return
    }

    const attached = entriesReference.current.reduce(
      (sum, entry) => sum + entry.sizeInBytes,
      0
    )
    const added = files.reduce((sum, file) => sum + file.size, 0)
    const message = attachmentLimitMessage(attached + added)

    setLimitError(message)

    if (message !== null) {
      return
    }

    const address = form.getValues('from')

    for (const file of files) {
      nextKey.current += 1

      const key = `upload-${nextKey.current}`

      updateEntries((current) => [
        ...current,
        {
          attachment: null,
          error: null,
          filename: file.name,
          key,
          progress: 0,
          sizeInBytes: file.size
        }
      ])

      void uploadFile(address, file, (progress) => {
        updateEntries((current) =>
          current.map((entry) =>
            entry.key === key ? { ...entry, progress } : entry
          )
        )
      }).then(
        ({ id }) => {
          if (!entriesReference.current.some((entry) => entry.key === key)) {
            return
          }

          updateEntries((current) =>
            current.map((entry) =>
              entry.key === key
                ? {
                    ...entry,
                    attachment: {
                      contentType: file.type,
                      filename: file.name,
                      id,
                      sizeInBytes: file.size
                    },
                    progress: 1
                  }
                : entry
            )
          )
          saver.markChanged()
        },
        (error: unknown) => {
          updateEntries((current) =>
            current.map((entry) =>
              entry.key === key
                ? {
                    ...entry,
                    error:
                      error instanceof Error
                        ? error.message
                        : 'The file could not be uploaded. Try again.'
                  }
                : entry
            )
          )
        }
      )
    }
  }

  function removeEntry(key: string) {
    const entry = entriesReference.current.find((item) => item.key === key)

    updateEntries((current) => current.filter((item) => item.key !== key))
    setLimitError(null)

    if (entry?.attachment !== null) {
      saver.markChanged()
    }
  }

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
        onSent(await sendDraft(id))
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
    const isToValid = commitPending('to')
    const isCcValid = commitPending('cc')

    if (!isToValid || !isCcValid) {
      return
    }

    await form.handleSubmit(send)()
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

  function handleKeyDown(event: KeyboardEvent<HTMLFormElement>) {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()

      if (!isSendDisabled) {
        void submit()
      }
    }
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault()
    setDragging(false)
    addFiles([...event.dataTransfer.files])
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

        <select
          className={selectClassName}
          disabled={isFromLocked}
          id="compose-from"
          {...form.register('from')}
        >
          {mailboxes.map((address) => (
            <option key={address} value={address}>
              {address}
            </option>
          ))}
        </select>
      </div>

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

      <div
        className={cn(
          'flex flex-col gap-2 rounded-md border border-dashed border-border p-3',
          dragging && 'border-accent bg-accent-soft'
        )}
        onDragLeave={() => {
          setDragging(false)
        }}
        onDragOver={(event) => {
          event.preventDefault()
          setDragging(true)
        }}
        onDrop={handleDrop}
      >
        <label className="inline-flex min-h-11 w-fit cursor-pointer items-center gap-2 rounded-md border border-border bg-surface px-3 text-sm font-medium has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-accent hover:bg-muted md:min-h-9">
          <Paperclip aria-hidden="true" className="size-4" />
          Attach files
          <input
            className="sr-only"
            multiple
            onChange={(event) => {
              addFiles([...(event.target.files ?? [])])
              event.target.value = ''
            }}
            type="file"
          />
        </label>

        <p className="text-xs text-muted-foreground">
          Or drop files here. Up to 25 MiB in total.
        </p>

        {limitError === null ? null : (
          <p className="text-sm text-red-700 dark:text-red-300" role="alert">
            {limitError}
          </p>
        )}

        {entries.length > 0 ? (
          <ul aria-label="Attached files" className="flex flex-col gap-2">
            {entries.map((entry) => (
              <li
                className="flex items-center gap-2 rounded-md bg-muted px-3 py-1.5 text-sm"
                key={entry.key}
              >
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate">{entry.filename}</span>

                  <span className="text-xs text-muted-foreground">
                    {formatSize(entry.sizeInBytes)}
                    {entry.attachment === null && entry.error === null
                      ? ' · Uploading…'
                      : ''}
                  </span>

                  {entry.attachment === null && entry.error === null ? (
                    <progress
                      aria-label={`Uploading ${entry.filename}`}
                      className="h-1.5 w-full"
                      max={1}
                      value={entry.progress}
                    />
                  ) : null}

                  {entry.error === null ? null : (
                    <span
                      className="text-xs text-red-700 dark:text-red-300"
                      role="alert"
                    >
                      {entry.error}
                    </span>
                  )}
                </span>

                <button
                  aria-label={`Remove ${entry.filename}`}
                  className="inline-flex size-11 shrink-0 items-center justify-center rounded-md outline-none hover:bg-border focus-visible:ring-2 focus-visible:ring-accent md:size-8"
                  onClick={() => {
                    removeEntry(entry.key)
                  }}
                  type="button"
                >
                  <X aria-hidden="true" className="size-4" />
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      {sendError === null ? null : (
        <p className="text-sm text-red-700 dark:text-red-300" role="alert">
          {sendError}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button disabled={isSendDisabled} type="submit">
          Send
        </Button>

        <Button onClick={() => void close()} variant="outline">
          Close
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
