import {
  displaySubject,
  EmailAddress,
  normalizeRecipient,
  threadCandidates
} from '@couriercrow/core'
import type { MessageId, ReceivedMessage, ThreadId } from '@couriercrow/core'
import { Effect, Option, Schema } from 'effect'
import type { SqlError } from 'effect/sql/SqlError'

import type { DatabaseTimeout } from '../database/database-timeout'
import { DirectoryRepository } from '../database/directory-repository'
import { ThreadRepository } from '../database/thread-repository'
import type {
  StoredMessageDetails,
  ThreadInOtherMailbox
} from '../database/thread-repository'
import { RawMailStore } from '../storage/raw-mail-store'
import { StorageError } from '../storage/raw-mail-store'
import { parseMail } from './parse-mail'
import type { ParsedMail } from './parse-mail'

export type ReceiveOutcome =
  | { _tag: 'AlreadyStored' }
  | { _tag: 'Rejected'; reason: string }
  | { _tag: 'Stored'; messageId: MessageId; threadId: ThreadId }

export interface ReceiveInput {
  raw: Uint8Array
  receivedAt: Date
  recipient: string
  // The SMTP envelope sender. Used as the From address when the message
  // cannot be parsed.
  sender: string
  // The authserv-id of the receiving server. Only an Authentication-Results
  // header that names this host is stored. Null stores none.
  trustedAuthenticationHost: string | null
}

const decodeEmailAddressOption = Schema.decodeUnknownOption(EmailAddress)
const unknownSender = 'unknown@unknown.invalid'
// More Reply-To addresses than this are dropped; a reply goes to the first.
const maxReplyTo = 20
// Attachments past this many are not stored apart from the raw message.
const maxStoredAttachments = 100

const unparsed: ParsedMail = {
  attachments: [],
  authentication: null,
  automatic: null,
  cc: [],
  from: null,
  html: null,
  inReplyTo: null,
  messageId: null,
  references: [],
  replyTo: [],
  subject: null,
  text: '',
  to: []
}

function toAddresses(values: readonly string[]): EmailAddress[] {
  return values.flatMap((value) => {
    const address = decodeEmailAddressOption(value)

    return Option.isSome(address) ? [address.value] : []
  })
}

function toHex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('')
}

function reject(reason: string): ReceiveOutcome {
  return { _tag: 'Rejected', reason }
}

// Everything written before saveMessage uses keys derived from the content, so
// a retry from the sender overwrites the same objects and leaves nothing
// behind. The message row is written last and counts as the commit.
export function receiveMail(
  input: ReceiveInput
): Effect.Effect<
  ReceiveOutcome,
  DatabaseTimeout | SqlError | StorageError | ThreadInOtherMailbox,
  DirectoryRepository | RawMailStore | ThreadRepository
> {
  return Effect.gen(function* () {
    const directory = yield* DirectoryRepository
    const store = yield* RawMailStore
    const threads = yield* ThreadRepository

    const recipient = normalizeRecipient(input.recipient)

    if (Option.isNone(recipient)) {
      return reject(`No such mailbox: ${input.recipient}`)
    }

    const mailbox = recipient.value
    const found = yield* directory.findActiveMailbox(mailbox)

    if (Option.isNone(found)) {
      return reject(`No such mailbox: ${mailbox}`)
    }

    const hash = toHex(
      yield* Effect.tryPromise({
        try: () =>
          crypto.subtle.digest('SHA-256', input.raw as Uint8Array<ArrayBuffer>),
        catch: () =>
          new StorageError({
            message:
              'Could not read the message to store it. Try again.'
          })
      })
    )
    const rawKey = `raw/${mailbox}/${hash}.eml`

    yield* store.put(rawKey, input.raw)

    const parsedMail = yield* Effect.tryPromise({
      try: () => parseMail(input.raw, input.trustedAuthenticationHost),
      catch: (cause) => cause
    }).pipe(Effect.option)
    const isParsed = Option.isSome(parsedMail)
    const parsed = Option.getOrElse(parsedMail, () => unparsed)

    const messageId = crypto.randomUUID() as MessageId

    const attachments: StoredMessageDetails['attachments'][number][] = []

    // Each attachment is a stored object and a row, so a message with
    // thousands of tiny parts could not be saved within D1's queries per
    // invocation. The first 100 are kept; the raw message has them all.
    const kept = parsed.attachments.slice(0, maxStoredAttachments)

    for (const [index, attachment] of kept.entries()) {
      const storageKey = `attachments/${mailbox}/${hash}/${index}`

      yield* store.put(storageKey, attachment.bytes)

      attachments.push({
        contentType: attachment.contentType,
        filename: attachment.filename,
        id: `${messageId}-${index}`,
        sizeInBytes: attachment.bytes.byteLength,
        storageKey
      })
    }

    const existingThread = yield* threads.findThreadByRfcIds(
      mailbox,
      threadCandidates({
        inReplyTo: parsed.inReplyTo,
        messageId: parsed.messageId,
        references: parsed.references
      })
    )
    const threadId = Option.getOrElse(
      existingThread,
      () => crypto.randomUUID() as ThreadId
    )

    const parsedFrom = Option.flatMap(
      Option.fromNullishOr(parsed.from),
      (sender) => decodeEmailAddressOption(sender.address)
    )
    // The display name belongs to the header address. When that address is
    // unusable and the envelope sender is used, the name is dropped.
    const from = Option.getOrElse(parsedFrom, () =>
      Option.getOrElse(decodeEmailAddressOption(input.sender), () =>
        decodeEmailAddressOption(unknownSender).pipe(Option.getOrThrow)
      )
    )
    const fromName = Option.isSome(parsedFrom)
      ? (parsed.from?.name ?? null)
      : null
    const to = toAddresses(parsed.to)

    const message: ReceivedMessage = {
      cc: toAddresses(parsed.cc),
      from: { address: from, name: fromName },
      html: parsed.html,
      id: messageId,
      isParsed,
      mailbox,
      receivedAt: input.receivedAt,
      state: 'received',
      subject: displaySubject(parsed.subject),
      text: parsed.text,
      threadId,
      to: to.length === 0 ? [mailbox] : to
    }

    const result = yield* threads.saveMessage(message, {
      attachments,
      authentication: parsed.authentication,
      ...(parsed.automatic === null ? {} : { automatic: parsed.automatic }),
      createdBy: null,
      hasMoreAttachments: parsed.attachments.length > kept.length,
      inReplyTo: parsed.inReplyTo,
      isFallbackSender: Option.isNone(parsedFrom),
      rawKey,
      references: parsed.references,
      replyTo: toAddresses(parsed.replyTo).slice(0, maxReplyTo),
      rfcMessageId: parsed.messageId
    })

    return result === 'duplicate'
      ? ({ _tag: 'AlreadyStored' } as const)
      : ({ _tag: 'Stored', messageId, threadId } as const)
  })
}
