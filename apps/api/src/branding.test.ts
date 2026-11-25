import { expect, test } from 'bun:test'

import { brandingFrom } from './branding'

test('reads the name and accent colour deploy put in the Worker variables', () => {
  expect(brandingFrom('Acme Mail', '#2563eb')).toEqual({ accentColor: '#2563eb', name: 'Acme Mail' })
})

test('falls back to Courier Crow and its own accent for empty or unusable values', () => {
  expect([
    brandingFrom(undefined, undefined),
    brandingFrom('  ', ''),
    brandingFrom('x'.repeat(41), 'red'),
    brandingFrom('Two\nlines', '#fff')
  ]).toEqual([
    { accentColor: null, name: 'Courier Crow' },
    { accentColor: null, name: 'Courier Crow' },
    { accentColor: null, name: 'Courier Crow' },
    { accentColor: null, name: 'Courier Crow' }
  ])
})
