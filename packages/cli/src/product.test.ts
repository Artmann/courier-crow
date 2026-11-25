import { expect, test } from 'bun:test'

import {
  appOfAppToken,
  appTokenName,
  deployTokenName,
  hostnameOfDeployToken
} from './product'

test('names the tokens for the product and the hostname', () => {
  expect([deployTokenName('mail.acme.dev'), appTokenName('shop', 'mail.acme.dev')]).toEqual([
    'courier-crow deploy mail.acme.dev',
    'courier-crow app shop mail.acme.dev'
  ])
})

test('finds the hostname of a deploy token and nothing in other names', () => {
  expect(
    [
      'courier-crow deploy mail.acme.dev',
      'courier-crow deploy ',
      'courier-crow app shop mail.acme.dev',
      'other deploy mail.acme.dev',
      'something else'
    ].map(hostnameOfDeployToken)
  ).toEqual(['mail.acme.dev', undefined, undefined, undefined, undefined])
})

test('finds the app and hostname of an app token and nothing in other names', () => {
  expect(
    [
      'courier-crow app shop mail.acme.dev',
      'courier-crow apps backup',
      'courier-crow app Shop mail.acme.dev',
      'courier-crow deploy mail.acme.dev',
      'other app shop mail.acme.dev'
    ].map(appOfAppToken)
  ).toEqual([{ app: 'shop', hostname: 'mail.acme.dev' }, undefined, undefined, undefined, undefined])
})
