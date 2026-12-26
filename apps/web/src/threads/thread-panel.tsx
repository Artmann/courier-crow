import type { ReactNode } from 'react'
import { Link } from 'react-router'

import { useContact } from '../api/queries'
import type { ContactDetails, Thread } from '../api/types'
import { formatThreadTime } from '../mailboxes/format-thread'
import { useInbox } from '../mailboxes/use-inbox'
import { AttachmentList } from './attachment-list'

const maxConversations = 5

// What the mail itself does not say, beside it on a wide screen: how much was
// written with this person before, and about what. The person is who wrote
// last, or who was written to when nobody answered yet.
export function ThreadPanel({ thread }: { thread: Thread }) {
  const messages = thread.messages.filter((message) => message.state !== 'draft')
  const received = messages.findLast((message) => message.state === 'received')
  const address = received?.from.address ?? messages.at(-1)?.to[0]
  // The count changes with every mail, and the history with it.
  const contact = useContact(thread.mailbox, address, messages.length)

  if (address === undefined) {
    return null
  }

  // One message shows its own attachments. Older ones are folded.
  const attachments =
    messages.length > 1 ? messages.flatMap((message) => message.attachments) : []

  return (
    <aside
      aria-label="Conversation details"
      className="sticky top-0 hidden max-h-[calc(100dvh-6.5rem)] w-72 shrink-0 flex-col gap-10 self-start overflow-y-auto pt-1 [scrollbar-width:thin] min-[1400px]:flex"
    >
      {/* An address of the domain itself has no history, and gets an error. */}
      {contact.data === undefined ? null : (
        <History
          details={contact.data}
          mailbox={thread.mailbox}
          name={received?.from.name ?? contact.data.contact.name ?? address}
          threadId={thread.id}
        />
      )}

      {attachments.length > 0 ? (
        <Section title="Attachments">
          <AttachmentList attachments={attachments} />
        </Section>
      ) : null}
    </aside>
  )
}

function History({
  details: { contact, threads },
  mailbox,
  name,
  threadId
}: {
  details: ContactDetails
  mailbox: string
  name: string
  threadId: string
}) {
  const { linkTo } = useInbox()
  const now = new Date()
  const others = threads.filter(({ id }) => id !== threadId).slice(0, maxConversations)

  return (
    <>
      <Section title={name}>
        <dl className="flex flex-col gap-4">
          <Row label="First mail">
            {new Date(contact.firstContactAt).toLocaleDateString(undefined, {
              dateStyle: 'long'
            })}

            <span className="mt-0.5 block text-muted-foreground">
              {contact.wroteFirst === 'contact' ? 'They wrote first' : 'You wrote first'}
            </span>
          </Row>

          <Row label="Received">{contact.receivedCount}</Row>
          <Row label="Sent">{contact.sentCount}</Row>
        </dl>
      </Section>

      {others.length > 0 ? (
        <Section title="Other conversations">
          <ul className="-mx-2 -mt-1.5 flex flex-col gap-px">
            {others.map((other) => (
              <li key={other.id}>
                <Link
                  className="flex min-h-8 items-center gap-3 rounded-[7px] px-2 outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
                  to={linkTo({ id: other.id, mailbox })}
                >
                  <span className="min-w-0 flex-1 truncate">
                    {other.subject === '' ? '(no subject)' : other.subject}
                  </span>

                  <time
                    className="shrink-0 text-xs text-muted-foreground tabular-nums"
                    dateTime={other.lastMessageAt}
                  >
                    {formatThreadTime(other.lastMessageAt, { now })}
                  </time>
                </Link>
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
    </>
  )
}

function Row({ children, label }: { children: ReactNode; label: string }) {
  return (
    <div className="flex gap-4">
      <dt className="w-16 shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 flex-1 wrap-anywhere">{children}</dd>
    </div>
  )
}

function Section({ children, title }: { children: ReactNode; title: string }) {
  return (
    <section className="flex flex-col gap-4">
      <h2 className="truncate font-medium text-muted-foreground">{title}</h2>
      {children}
    </section>
  )
}
