import { Fragment, type ReactNode } from 'react'

import type { Thread } from '../api/types'
import { AttachmentList } from './attachment-list'
import { fullTime, hasOwnReplyTo } from './message-card'

// What is known about the conversation, beside it on a wide screen. It is
// about the newest mail that came in, or the newest one sent when none did.
export function ThreadPanel({ thread }: { thread: Thread }) {
  const messages = thread.messages.filter((message) => message.state !== 'draft')
  const message =
    messages.findLast((candidate) => candidate.state === 'received') ?? messages.at(-1)

  if (message === undefined) {
    return null
  }

  const attachments = messages.flatMap((candidate) => candidate.attachments)

  return (
    <aside
      aria-label="Conversation details"
      className="sticky top-0 hidden max-h-[calc(100dvh-6.5rem)] w-72 shrink-0 flex-col gap-10 self-start overflow-y-auto pt-1 [scrollbar-width:thin] min-[1400px]:flex"
    >
      <Section title="Details">
        <dl className="flex flex-col gap-4">
          <Row label="From">
            {message.from.name === null ? null : (
              <span className="mb-0.5 block">{message.from.name}</span>
            )}

            <span className={message.from.name === null ? undefined : 'text-muted-foreground'}>
              <Addresses values={[message.from.address]} />
            </span>
          </Row>

          {hasOwnReplyTo(message) ? (
            <Row label="Reply-To">
              <Addresses values={message.replyTo} />
            </Row>
          ) : null}

          <Row label="To">
            <Addresses values={message.to} />
          </Row>

          {message.cc.length > 0 ? (
            <Row label="Cc">
              <Addresses values={message.cc} />
            </Row>
          ) : null}

          <Row label={message.state === 'received' ? 'Received' : 'Sent'}>
            {fullTime(message.sentAt ?? message.createdAt)}
          </Row>
        </dl>
      </Section>

      {attachments.length > 0 ? (
        <Section title="Attachments">
          <AttachmentList attachments={attachments} />
        </Section>
      ) : null}
    </aside>
  )
}

// A long address breaks before its @, not in the middle of a word.
function Addresses({ values }: { values: string[] }) {
  return values.map((value, index) => {
    const at = value.lastIndexOf('@')

    return (
      <Fragment key={`${index} ${value}`}>
        {index === 0 ? '' : ', '}
        {value.slice(0, Math.max(at, 0))}
        <wbr />
        {value.slice(Math.max(at, 0))}
      </Fragment>
    )
  })
}

function Row({ children, label }: { children: ReactNode; label: string }) {
  return (
    <div className="flex gap-4">
      <dt className="w-16 shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 flex-1 text-balance wrap-anywhere">{children}</dd>
    </div>
  )
}

function Section({ children, title }: { children: ReactNode; title: string }) {
  return (
    <section className="flex flex-col gap-4">
      <h2 className="font-medium text-muted-foreground">{title}</h2>
      {children}
    </section>
  )
}
