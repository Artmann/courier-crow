import { EmailAddress } from '@couriercrow/core'
import { Effect, Layer, Schema } from 'effect'
import { expect, test } from 'bun:test'

import { MailboxApiError } from './mailbox-api'
import { MailboxApiFake } from './mailbox-api.fake'
import type { MailboxApiFakeOptions } from './mailbox-api.fake'
import {
  purge,
  PurgeRefused,
  purgeNeedsTerminalMessage,
  purgeWithConfirmation
} from './purge'
import { TerminalFake } from './terminal.fake'
import type { TerminalFakeOptions } from './terminal.fake'

const hello = Schema.decodeUnknownSync(EmailAddress)('hello@acme.dev')

test('refuses when the typed address is different', async () => {
  const purged: EmailAddress[] = []
  const error = await Effect.runPromise(
    purge(hello, { confirmedAddress: 'hello@acme.de' }).pipe(
      Effect.flip,
      Effect.provide(MailboxApiFake({}, { appliedChanges: [], purged }))
    )
  )

  expect(error).toEqual(
    new PurgeRefused({
      message:
        'Type the full address hello@acme.dev to confirm. Nothing was deleted.'
    })
  )
  expect(purged).toEqual([])
})

test('returns the count of the API for an archived mailbox', async () => {
  const purged: EmailAddress[] = []

  expect(
    await Effect.runPromise(
      purge(hello, { confirmedAddress: 'hello@acme.dev' }).pipe(
        Effect.provide(
          MailboxApiFake(
            { deletedMessages: 12 },
            { appliedChanges: [], purged }
          )
        )
      )
    )
  ).toEqual({ deletedMessages: 12 })
  expect(purged).toEqual([hello])
})

test('shows the message of the API when the mailbox is not archived', async () => {
  const message =
    'hello@acme.dev is still active. Remove it from mail.config.ts and deploy before purging.'

  expect(
    await Effect.runPromise(
      purge(hello, { confirmedAddress: 'hello@acme.dev' }).pipe(
        Effect.flip,
        Effect.provide(
          MailboxApiFake({ purgeFailure: new MailboxApiError({ message }) })
        )
      )
    )
  ).toEqual(new MailboxApiError({ message }))
})

function confirmed(
  terminal: TerminalFakeOptions,
  api: MailboxApiFakeOptions = {}
) {
  const lines: string[] = []
  const purged: EmailAddress[] = []
  const layer = Layer.mergeAll(
    MailboxApiFake(api, { appliedChanges: [], purged }),
    TerminalFake(terminal, lines)
  )

  return { layer, lines, purged }
}

test('warns, asks for the address and purges', async () => {
  const { layer, lines, purged } = confirmed(
    { answers: ['hello@acme.dev'] },
    { deletedMessages: 3 }
  )

  expect(
    await Effect.runPromise(
      purgeWithConfirmation(hello).pipe(Effect.provide(layer))
    )
  ).toEqual({ deletedMessages: 3 })
  expect(lines).toEqual([
    'This deletes all mail in hello@acme.dev for good. It cannot be undone.',
    '? Type hello@acme.dev to confirm:'
  ])
  expect(purged).toEqual([hello])
})

test('calls the API again until the purge is finished and shows the progress', async () => {
  const { layer, lines, purged } = confirmed(
    { answers: ['hello@acme.dev'] },
    { purgeRounds: [10_000, 10_000, 1200] }
  )

  expect(
    await Effect.runPromise(
      purgeWithConfirmation(hello).pipe(Effect.provide(layer))
    )
  ).toEqual({ deletedMessages: 21_200 })
  expect(lines).toEqual([
    'This deletes all mail in hello@acme.dev for good. It cannot be undone.',
    '? Type hello@acme.dev to confirm:',
    'Deleted 10000 messages so far. Still deleting…',
    'Deleted 20000 messages so far. Still deleting…'
  ])
  expect(purged).toEqual([hello, hello, hello])
})

test('deletes nothing when the typed address does not match', async () => {
  const { layer, purged } = confirmed({ answers: ['yes'] })

  expect(
    await Effect.runPromise(
      purgeWithConfirmation(hello).pipe(Effect.flip, Effect.provide(layer))
    )
  ).toEqual(
    new PurgeRefused({
      message:
        'Type the full address hello@acme.dev to confirm. Nothing was deleted.'
    })
  )
  expect(purged).toEqual([])
})

test('refuses when the output is not a terminal', async () => {
  const { layer, lines, purged } = confirmed({ stdoutIsTerminal: false })

  expect(
    (
      await Effect.runPromise(
        purgeWithConfirmation(hello).pipe(Effect.flip, Effect.provide(layer))
      )
    ).message
  ).toEqual(purgeNeedsTerminalMessage)
  expect(lines).toEqual([])
  expect(purged).toEqual([])
})

test('answers an input that ends like a wrong address', async () => {
  const { layer, purged } = confirmed({ answers: [] })

  expect(
    await Effect.runPromise(
      purgeWithConfirmation(hello).pipe(Effect.flip, Effect.provide(layer))
    )
  ).toBeInstanceOf(PurgeRefused)
  expect(purged).toEqual([])
})

test('refuses without a terminal for input and does not ask', async () => {
  const { layer, lines, purged } = confirmed({ stdinIsTerminal: false })

  expect(
    await Effect.runPromise(
      purgeWithConfirmation(hello).pipe(Effect.flip, Effect.provide(layer))
    )
  ).toEqual(new PurgeRefused({ message: purgeNeedsTerminalMessage }))
  expect(purgeNeedsTerminalMessage).toEqual(
    'Purging deletes mail for good and needs to be confirmed by hand. Run it in a terminal.'
  )
  expect(lines).toEqual([])
  expect(purged).toEqual([])
})
