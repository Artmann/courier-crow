import { describe, expect, test } from 'bun:test'

import { displaySubject, threadCandidates } from './threading'

describe('threadCandidates', () => {
  test('puts inReplyTo first, then references newest first', () => {
    expect(
      threadCandidates({
        inReplyTo: '<c@x>',
        messageId: '<d@x>',
        references: ['<a@x>', '<b@x>', '<c@x>']
      })
    ).toEqual(['<c@x>', '<b@x>', '<a@x>'])
  })

  test('is empty when there are no headers', () => {
    expect(
      threadCandidates({ inReplyTo: null, messageId: null, references: [] })
    ).toEqual([])
  })

  test('uses inReplyTo when there are no references', () => {
    expect(
      threadCandidates({
        inReplyTo: '<a@x>',
        messageId: '<b@x>',
        references: []
      })
    ).toEqual(['<a@x>'])
  })
})

describe('displaySubject', () => {
  test('falls back to (no subject)', () => {
    expect(displaySubject(null)).toEqual('(no subject)')
    expect(displaySubject('')).toEqual('(no subject)')
    expect(displaySubject('   ')).toEqual('(no subject)')
  })

  test('returns a subject as it is', () => {
    expect(displaySubject('Hello')).toEqual('Hello')
  })
})
