import { expect, test } from 'bun:test'

import { configNeedsPath, parseArguments, usage } from './bin'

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
  expect(parseArguments(['deploy'])).toEqual(expected)
  expect(parseArguments(['plan', '--nope'])).toEqual(expected)
})
