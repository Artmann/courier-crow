import { EmailAddress } from '@couriercrow/core'
import { Schema } from 'effect'
import { expect, test } from 'bun:test'

import packageJson from '../package.json'
import {
  cliVersion,
  configNeedsPath,
  defectMessage,
  parseArguments,
  purgeNeedsAddress,
  rotateNeedsName,
  setSecretNeedsName,
  usage
} from './bin'

test('prints a defect without the control characters it may carry', () => {
  expect(defectMessage(new Error('bad \u001b[2Jvalue'))).toEqual(
    'Something went wrong inside Courier Crow: bad ?[2Jvalue. This is a bug.'
  )
  expect(defectMessage('plain\u0007')).toEqual(
    'Something went wrong inside Courier Crow: plain?. This is a bug.'
  )
})

test('parses plan with defaults', () => {
  expect(parseArguments(['plan'])).toEqual({
    _tag: 'Plan',
    configPath: './mail.config.ts',
    takeOver: false
  })
})

test('parses --config and --take-over', () => {
  expect(parseArguments(['plan', '--take-over', '--config', 'a/mail.ts'])).toEqual({
    _tag: 'Plan',
    configPath: 'a/mail.ts',
    takeOver: true
  })
})

test('asks for a path when --config has none', () => {
  const expected = { _tag: 'Usage' as const, message: configNeedsPath }

  expect(parseArguments(['plan', '--config'])).toEqual(expected)
  expect(parseArguments(['plan', '--config', '--take-over'])).toEqual(expected)
  expect(configNeedsPath).toEqual(
    '--config needs a path, for example --config ./mail.config.ts'
  )
})

test('prints usage for an unknown command or flag', () => {
  const expected = { _tag: 'Usage' as const, message: usage }

  expect(parseArguments([])).toEqual(expected)
  expect(parseArguments(['nope'])).toEqual(expected)
  expect(parseArguments(['plan', '--nope'])).toEqual(expected)
  expect(parseArguments(['plan', '--yes'])).toEqual(expected)
  expect(parseArguments(['deploy', '--nope'])).toEqual(expected)
  expect(parseArguments(['purge', 'hello@acme.dev', '--take-over'])).toEqual(
    expected
  )
})

test('parses deploy with its flags', () => {
  expect(parseArguments(['deploy'])).toEqual({
    _tag: 'Deploy',
    configPath: './mail.config.ts',
    skipChecks: false,
    takeOver: false,
    yes: false
  })
  expect(
    parseArguments(['deploy', '--yes', '--take-over', '--skip-checks', '--config', 'a/mail.ts'])
  ).toEqual({
    _tag: 'Deploy',
    configPath: 'a/mail.ts',
    skipChecks: true,
    takeOver: true,
    yes: true
  })
  expect(parseArguments(['plan', '--skip-checks'])).toEqual({ _tag: 'Usage', message: usage })
})

test('parses purge with an address and has no --yes', () => {
  expect(
    parseArguments(['purge', 'hello@acme.dev', '--config', 'a/mail.ts'])
  ).toEqual({
    _tag: 'Purge',
    address: Schema.decodeUnknownSync(EmailAddress)('hello@acme.dev'),
    configPath: 'a/mail.ts'
  })
  expect(parseArguments(['purge', 'hello@acme.dev', '--yes'])).toEqual({
    _tag: 'Usage',
    message: usage
  })
})

test('parses rotate-app-secret with the name of an app', () => {
  const expected = { _tag: 'Usage' as const, message: rotateNeedsName }

  expect(
    parseArguments(['rotate-app-secret', 'shop', '--config', 'a/mail.ts'])
  ).toEqual({ _tag: 'RotateAppSecret', configPath: 'a/mail.ts', name: 'shop' })
  expect(parseArguments(['rotate-app-secret'])).toEqual(expected)
  expect(parseArguments(['rotate-app-secret', 'Shop!'])).toEqual(expected)
  expect(parseArguments(['rotate-app-secret', 'shop', 'blog'])).toEqual(expected)
  expect(parseArguments(['rotate-app-secret', 'shop', '--yes'])).toEqual({
    _tag: 'Usage',
    message: usage
  })
})

test('parses set-secret with the one secret it takes', () => {
  const expected = { _tag: 'Usage' as const, message: setSecretNeedsName }

  expect(parseArguments(['set-secret', 'RESEND_API_KEY'])).toEqual({
    _tag: 'SetSecret',
    configPath: './mail.config.ts',
    name: 'RESEND_API_KEY'
  })
  expect(parseArguments(['set-secret'])).toEqual(expected)
  expect(parseArguments(['set-secret', 'OTHER_KEY'])).toEqual(expected)
  expect(parseArguments(['set-secret', 'RESEND_API_KEY', 're_value'])).toEqual(expected)
  expect(setSecretNeedsName).toEqual(
    'set-secret takes the name of the secret, and only RESEND_API_KEY for now: bunx couriercrow set-secret RESEND_API_KEY. It asks for the value, or reads it from stdin.'
  )
})

test('parses --version and -v', () => {
  expect([parseArguments(['--version']), parseArguments(['-v'])]).toEqual([
    { _tag: 'Version' },
    { _tag: 'Version' }
  ])
  expect(parseArguments(['--version', 'plan'])).toEqual({ _tag: 'Usage', message: usage })
})

test('the version is the version of the package', () => {
  expect(cliVersion).toEqual(packageJson.version)
})

test('asks for a valid address when purge has none', () => {
  const expected = { _tag: 'Usage' as const, message: purgeNeedsAddress }

  expect(parseArguments(['purge'])).toEqual(expected)
  expect(parseArguments(['purge', 'not-an-address'])).toEqual(expected)
  expect(parseArguments(['purge', 'a@acme.dev', 'b@acme.dev'])).toEqual(
    expected
  )
})
