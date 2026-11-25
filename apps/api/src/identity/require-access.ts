import { EmailAddress } from '@couriercrow/core'
import { Effect, Option, Schema } from 'effect'
import { HttpServerRequest } from 'effect/http'
import type { SqlError } from 'effect/sql/SqlError'

import type { DatabaseTimeout } from '../database/database-timeout'
import { DirectoryRepository } from '../database/directory-repository'
import { ReadingQueries } from '../database/reading-queries'
import { Forbidden, Unprocessable } from '../http-errors'
import { Identity, unknownClientMessage } from './identity'

type Failure = DatabaseTimeout | SqlError

const decodeEmailAddress = Schema.decodeUnknownOption(EmailAddress)

export interface SignedInPerson {
  email: EmailAddress
  name: string
}

// Who is calling, as a person who is listed under people. Fails with
// NotSignedIn, or Forbidden for the deploy command, sending apps and people
// the config does not list.
export const requirePerson = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest
  const caller = yield* (yield* Identity).caller(request)

  if (caller._tag === 'UnknownClient') {
    return yield* Effect.fail(new Forbidden({ message: unknownClientMessage }))
  }

  if (caller._tag !== 'Person') {
    return yield* Effect.fail(
      new Forbidden({ message: 'These endpoints are for people.' })
    )
  }

  const person = yield* (yield* ReadingQueries).findPerson(caller.email)

  if (Option.isNone(person)) {
    return yield* Effect.fail(
      new Forbidden({
        message: `${caller.email} is not listed under people in mail.config.ts. Ask the owner to add you.`
      })
    )
  }

  return { email: caller.email, name: person.value.name } satisfies SignedInPerson
})

// Nothing is written to an archived mailbox: no mail is sent from it and its
// snippets and contacts stay as they are. `doing` ends the message, as in
// "before sending from it".
export function requireActive(
  mailbox: EmailAddress,
  doing: string
): Effect.Effect<void, Unprocessable | Failure, DirectoryRepository> {
  return Effect.gen(function* () {
    const found = yield* (yield* DirectoryRepository).findActiveMailbox(mailbox)

    if (Option.isNone(found)) {
      return yield* Effect.fail(
        new Unprocessable({
          message: `${mailbox} is archived. Add it back to mail.config.ts and deploy before ${doing}.`
        })
      )
    }
  })
}

// Fails with Forbidden unless the person has access to the mailbox. A mailbox
// that does not exist answers the same way, so the answer does not show which
// addresses exist.
export function requireAccess(
  person: SignedInPerson,
  mailbox: string
): Effect.Effect<EmailAddress, Forbidden | Failure, ReadingQueries> {
  return Effect.gen(function* () {
    const address = decodeEmailAddress(mailbox)
    const forbidden = new Forbidden({
      message: `You do not have access to ${mailbox}. Ask the owner to add you to that mailbox in mail.config.ts.`
    })

    if (Option.isNone(address)) {
      return yield* Effect.fail(forbidden)
    }

    const hasAccess = yield* (yield* ReadingQueries).hasAccess(
      person.email,
      address.value
    )

    if (!hasAccess) {
      return yield* Effect.fail(forbidden)
    }

    return address.value
  })
}
