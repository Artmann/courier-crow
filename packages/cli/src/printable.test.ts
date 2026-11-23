import { expect, test } from 'bun:test'

import { printable } from './printable'

test('replaces control characters, line separators and bidi overrides', () => {
  expect(printable('a\x1b[2Jb‮c⁦d e f\ng\x00h')).toEqual(
    'a?[2Jb?c?d?e?f?g?h'
  )
})

test('keeps ordinary text, arrows and accents', () => {
  expect(printable('sales@acme.dev → forward to Zoë <x@y.z>')).toEqual(
    'sales@acme.dev → forward to Zoë <x@y.z>'
  )
})
