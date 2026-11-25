import { expect, test } from 'bun:test'
import { EmailAddress } from '@couriercrow/core'
import { Effect, Schema } from 'effect'
import { HttpServerRequest } from 'effect/http'

import { Forbidden } from '../http-errors'
import { IdentityFixed } from '../testing/identity-fixed'
import type { Caller } from './identity'
import { requireSendingApp } from './require-sending-app'

function check(caller: Caller) {
  const request = HttpServerRequest.fromWeb(
    new Request('https://mail.acme.dev/api/transactional/messages')
  )

  return Effect.runPromise(
    requireSendingApp.pipe(
      Effect.provide(IdentityFixed(caller)),
      Effect.provideService(HttpServerRequest.HttpServerRequest, request),
      Effect.match({
        onFailure: (failure) => ({ _tag: 'Failure', failure }),
        onSuccess: (success) => ({ _tag: 'Success', success })
      })
    )
  )
}

test('a sending app passes with its name', async () => {
  expect<unknown>(await check({ _tag: 'SendingApp', name: 'shop' })).toEqual({
    _tag: 'Success',
    success: { name: 'shop' }
  })
})

test('a person and the deploy command are refused', async () => {
  const refused = {
    _tag: 'Failure',
    failure: new Forbidden({
      message: 'Only apps declared in mail.config.ts can send through this endpoint.'
    })
  }
  const person: Caller = {
    _tag: 'Person',
    email: Schema.decodeUnknownSync(EmailAddress)('chris@example.com')
  }

  expect<unknown>(await check(person)).toEqual(refused)
  expect<unknown>(await check({ _tag: 'DeployClient' })).toEqual(refused)
})
