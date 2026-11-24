import { Button, Skeleton, Textarea } from '@mailbox/ui'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ChevronLeft, PenSquare } from 'lucide-react'
import { useState } from 'react'
import { Link, useParams } from 'react-router'
import invariant from 'tiny-invariant'

import { updateContact } from '../api/actions'
import { contactQuery, useContact } from '../api/queries'
import type { Contact, ContactDetails, ContactStatus, MailboxSummary } from '../api/types'
import { fullTime } from '../apps/series-state'
import { formatThreadTime } from '../mailboxes/format-thread'
import type { SaverStatus } from '../threads/draft-saver'
import { contactsPath, threadPath, writeToPath } from '../paths'
import { statuses, statusLabel } from './contact-status'
import { NoteSaver } from './note-saver'

const selectClassName =
  'min-h-11 w-full rounded-md border border-border bg-surface px-3 text-base text-foreground outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-70 md:min-h-9 md:w-60 md:text-sm'

// One contact of a mailbox: who they are, where things stand, a note, and the
// threads with them. An archived mailbox shows it without changes.
export function ContactPage({ mailbox }: { mailbox: MailboxSummary }) {
  const { contactAddress } = useParams()

  invariant(contactAddress, 'The route always has a contact address.')

  const details = useContact(mailbox.address, contactAddress)

  return (
    <div className="flex min-h-full flex-col bg-background">
      <div className="border-b border-border bg-surface">
        <Link
          className="inline-flex min-h-12 items-center gap-1 px-3 text-sm font-medium text-accent outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
          to={contactsPath(mailbox.address)}
        >
          <ChevronLeft aria-hidden="true" className="size-4" />
          Contacts of {mailbox.address}
        </Link>
      </div>

      <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 p-4 md:p-6">
        {details.isPending ? (
          <div aria-busy="true" aria-label="Loading the contact" className="flex flex-col gap-3" role="status">
            <Skeleton className="h-6 w-1/2" />
            <Skeleton className="h-4 w-2/3" />
          </div>
        ) : details.isError ? (
          <div className="flex flex-col items-start gap-3" role="alert">
            <p className="text-sm">{details.error.message}</p>

            <Button
              onClick={() => {
                void details.refetch()
              }}
              variant="outline"
            >
              Try again
            </Button>
          </div>
        ) : (
          <ContactDetailsView
            details={details.data}
            key={details.data.contact.address}
            mailbox={mailbox}
          />
        )}
      </div>
    </div>
  )
}

function ContactDetailsView({
  details,
  mailbox
}: {
  details: ContactDetails
  mailbox: MailboxSummary
}) {
  const { contact, threads } = details
  const isArchived = mailbox.state === 'archived'
  const queryClient = useQueryClient()
  const title = contact.name ?? contact.address
  const now = new Date()

  // The answer of every save is the contact as stored now.
  function remember(updated: Contact) {
    queryClient.setQueryData<ContactDetails>(
      contactQuery(mailbox.address, contact.address).queryKey,
      (current) => (current === undefined ? current : { ...current, contact: updated })
    )
    void queryClient.invalidateQueries({ queryKey: ['contacts', mailbox.address] })
  }

  const saveStatus = useMutation({
    mutationFn: (status: ContactStatus) =>
      updateContact(mailbox.address, contact.address, { status }),
    onSuccess: remember
  })

  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <h1 className="text-xl font-semibold wrap-anywhere">{title}</h1>

          {contact.name === null ? null : (
            <p className="text-sm text-muted-foreground wrap-anywhere">{contact.address}</p>
          )}
        </div>

        {isArchived ? null : (
          <Link
            className="inline-flex min-h-11 items-center gap-2 rounded-md bg-accent px-4 text-sm font-medium text-accent-foreground outline-none hover:bg-accent/90 focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 md:min-h-9"
            to={writeToPath(mailbox.address, contact.address)}
          >
            <PenSquare aria-hidden="true" className="size-4" />
            Write
          </Link>
        )}
      </div>

      {isArchived ? (
        <p className="text-sm" role="note">
          {mailbox.address} is archived. The status and the note can be read but not
          changed.
        </p>
      ) : null}

      <div className="flex flex-col gap-1">
        <label className="text-sm font-medium" htmlFor="contact-status">
          Status
        </label>

        <select
          className={selectClassName}
          disabled={isArchived || saveStatus.isPending}
          id="contact-status"
          onChange={(event) => {
            const status = statuses.find((candidate) => candidate === event.target.value)

            if (status !== undefined) {
              saveStatus.mutate(status)
            }
          }}
          value={saveStatus.isPending ? (saveStatus.variables ?? contact.status) : contact.status}
        >
          {statuses.map((status) => (
            <option key={status} value={status}>
              {statusLabel(status)}
            </option>
          ))}
        </select>

        {saveStatus.isError ? (
          <p className="text-sm text-red-700 dark:text-red-300" role="alert">
            {saveStatus.error.message}
          </p>
        ) : null}
      </div>

      <NoteField
        contact={contact}
        isReadOnly={isArchived}
        mailbox={mailbox.address}
        onSaved={remember}
      />

      <ul aria-label="Facts" className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-3">
        <Fact label="Wrote first" value={contact.wroteFirst === 'mailbox' ? 'We did' : 'They did'} />
        <Fact label="Sent" value={String(contact.sentCount)} />
        <Fact label="Received" value={String(contact.receivedCount)} />
        <Fact label="First mail" value={fullTime(contact.firstContactAt)} />
        <Fact label="Last sent" value={contact.lastSentAt === null ? 'Never' : fullTime(contact.lastSentAt)} />
        <Fact
          label="Last received"
          value={contact.lastReceivedAt === null ? 'Never' : fullTime(contact.lastReceivedAt)}
        />
      </ul>

      <section className="flex flex-col gap-2">
        <h2 className="text-base font-semibold">Threads</h2>

        <ul aria-label={`Threads with ${title}`} className="flex flex-col divide-y divide-border rounded-lg border border-border bg-surface">
          {threads.map((thread) => (
            <li key={thread.id}>
              <Link
                className="flex min-h-12 items-center justify-between gap-3 px-4 py-2 text-sm outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
                to={threadPath(mailbox.address, thread.id)}
              >
                <span className={thread.isRead ? 'min-w-0 truncate' : 'min-w-0 truncate font-semibold'}>
                  {thread.subject === '' ? '(no subject)' : thread.subject}
                </span>

                <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                  {formatThreadTime(thread.lastMessageAt, { now })}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      </section>
    </>
  )
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <li className="flex flex-col gap-0.5 rounded-md bg-muted px-3 py-2">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span>{value}</span>
    </li>
  )
}

// The note, saved when the field is left. A save that fails keeps the text
// and says why; leaving the field again tries again.
function NoteField({
  contact,
  isReadOnly,
  mailbox,
  onSaved
}: {
  contact: Contact
  isReadOnly: boolean
  mailbox: string
  onSaved: (contact: Contact) => void
}) {
  const [note, setNote] = useState(contact.note)
  const [status, setStatus] = useState<{ message: string | null; value: SaverStatus }>({
    message: null,
    value: 'idle'
  })
  const [saver] = useState(
    () =>
      new NoteSaver({
        initial: contact.note,
        onStatus: (value, message) => {
          setStatus({ message: message ?? null, value })
        },
        save: async (text) => {
          onSaved(await updateContact(mailbox, contact.address, { note: text }))
        }
      })
  )

  return (
    <div className="flex flex-col gap-1">
      <label className="text-sm font-medium" htmlFor="contact-note">
        Note
      </label>

      <Textarea
        className="min-h-28"
        id="contact-note"
        onBlur={() => {
          void saver.save(note)
        }}
        onChange={(event) => {
          setNote(event.target.value)
        }}
        placeholder={isReadOnly ? undefined : 'Where things stand, what to do next'}
        readOnly={isReadOnly}
        value={note}
      />

      <p
        aria-label="Note status"
        aria-live="polite"
        className={
          status.value === 'error'
            ? 'min-h-5 text-sm text-red-700 dark:text-red-300'
            : 'min-h-5 text-sm text-muted-foreground'
        }
        role="status"
      >
        {status.value === 'saving'
          ? 'Saving…'
          : status.value === 'saved'
            ? 'Saved'
            : status.value === 'error'
              ? `Not saved. ${status.message ?? 'Try again.'}`
              : ''}
      </p>
    </div>
  )
}
