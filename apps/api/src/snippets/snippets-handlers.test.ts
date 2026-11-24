import { expect, test } from 'bun:test'
import { EmailAddress } from '@mailbox/core'
import { Schema } from 'effect'

import { purgeMailboxAndMail } from '../administration/purge-mailbox'
import type { Caller } from '../identity/identity'
import { chris, sam, setupOutreach } from '../testing/outreach-world'

const decodeEmail = Schema.decodeUnknownSync(EmailAddress)

const stranger: Caller = { _tag: 'Person', email: decodeEmail('chris@other.com') }

const noAccessToBilling =
  'You do not have access to billing@acme.dev. Ask the owner to add you to that mailbox in mail.config.ts.'
const snippetGone = 'This snippet no longer exists. Refresh the list.'

const anyTime = expect.any(String)

function snippet(overrides: Record<string, unknown>) {
  return {
    createdAt: anyTime,
    createdBy: 'chris@example.com',
    id: expect.any(String),
    updatedAt: anyTime,
    updatedBy: 'chris@example.com',
    ...overrides
  }
}

test('a snippet is added, listed, changed and deleted', async () => {
  const { json } = await setupOutreach()
  const base = '/api/mailboxes/hello@acme.dev/snippets'

  const added = await json(chris, 'POST', base, {
    name: '  Intro  ',
    text: 'Hi {{firstName}}, I am {{myName}}.'
  })
  const id = (added.body as { id: string }).id
  const listed = await json(sam, 'GET', base)
  const changed = await json(sam, 'PUT', `${base}/${id}`, {
    name: 'Opener',
    text: 'Hello {{name}}.'
  })
  const deleted = await json(chris, 'DELETE', `${base}/${id}`)
  const deletedAgain = await json(chris, 'DELETE', `${base}/${id}`)

  expect({
    added,
    changed,
    deleted,
    deletedAgain,
    empty: await json(chris, 'GET', base),
    listed
  }).toEqual({
    added: {
      body: snippet({ name: 'Intro', text: 'Hi {{firstName}}, I am {{myName}}.' }),
      status: 200
    },
    changed: {
      body: snippet({ id, name: 'Opener', text: 'Hello {{name}}.', updatedBy: 'sam@example.com' }),
      status: 200
    },
    deleted: { body: null, status: 204 },
    deletedAgain: { body: null, status: 204 },
    empty: { body: { nextCursor: null, snippets: [] }, status: 200 },
    listed: {
      body: {
        nextCursor: null,
        snippets: [snippet({ id, name: 'Intro', text: 'Hi {{firstName}}, I am {{myName}}.' })]
      },
      status: 200
    }
  })
})

test('snippets are listed by name, 50 a page, and searched in name and text', async () => {
  const { json } = await setupOutreach()
  const base = '/api/mailboxes/hello@acme.dev/snippets'

  for (let number = 0; number < 52; number += 1) {
    await json(chris, 'POST', base, {
      name: `Snippet ${String(number).padStart(2, '0')}`,
      text: number === 7 ? 'Follow up 100% of the time' : 'Text'
    })
  }

  await json(chris, 'POST', base, { name: 'alpha', text: 'Lower case' })

  const first = await json(chris, 'GET', base)
  const firstBody = first.body as { nextCursor: string; snippets: { name: string }[] }
  const second = await json(chris, 'GET', `${base}?cursor=${encodeURIComponent(firstBody.nextCursor)}`)
  const searched = await json(chris, 'GET', `${base}?search=${encodeURIComponent('100%')}`)
  const byName = await json(chris, 'GET', `${base}?search=ALPHA`)

  expect({
    byName: (byName.body as { snippets: { name: string }[] }).snippets.map((found) => found.name),
    first: firstBody.snippets.map((found) => found.name).slice(0, 2),
    firstCount: firstBody.snippets.length,
    second: (second.body as { snippets: { name: string }[] }).snippets.map((found) => found.name),
    searched: (searched.body as { snippets: { name: string }[] }).snippets.map((found) => found.name)
  }).toEqual({
    byName: ['alpha'],
    first: ['alpha', 'Snippet 00'],
    firstCount: 50,
    second: ['Snippet 49', 'Snippet 50', 'Snippet 51'],
    searched: ['Snippet 07']
  })
})

test('a name is needed, unique in the mailbox and at most 60 characters; the text at most 10,000', async () => {
  const { json } = await setupOutreach()
  const base = '/api/mailboxes/hello@acme.dev/snippets'

  await json(chris, 'POST', base, { name: 'Intro', text: 'Hi' })
  const other = await json(chris, 'POST', base, { name: 'Other', text: 'Hi' })
  const otherId = (other.body as { id: string }).id

  expect({
    empty: await json(chris, 'POST', base, { name: '   ', text: 'Hi' }),
    longName: await json(chris, 'POST', base, { name: 'n'.repeat(61), text: 'Hi' }),
    longText: await json(chris, 'POST', base, { name: 'Long', text: 'x'.repeat(10_001) }),
    otherMailbox: (await json(chris, 'POST', '/api/mailboxes/billing@acme.dev/snippets', { name: 'Intro', text: 'Hi' })).status,
    renamedOntoTaken: await json(chris, 'PUT', `${base}/${otherId}`, { name: 'Intro', text: 'Hi' }),
    taken: await json(chris, 'POST', base, { name: 'Intro', text: 'Hello' })
  }).toEqual({
    empty: { body: { message: 'Give the snippet a name.' }, status: 422 },
    longName: { body: { message: 'A snippet name can be at most 60 characters.' }, status: 422 },
    longText: {
      body: { message: 'A snippet can be at most 10,000 characters. This one has 10,001.' },
      status: 422
    },
    otherMailbox: 200,
    renamedOntoTaken: {
      body: { message: 'A snippet named "Intro" already exists in this mailbox. Pick another name.' },
      status: 409
    },
    taken: {
      body: { message: 'A snippet named "Intro" already exists in this mailbox. Pick another name.' },
      status: 409
    }
  })
})

test('a snippet name is taken whatever its case and its runs of spaces', async () => {
  const { json } = await setupOutreach()
  const base = '/api/mailboxes/hello@acme.dev/snippets'

  await json(chris, 'POST', base, { name: 'Follow up', text: 'Hi' })
  const other = await json(chris, 'POST', base, { name: 'Other', text: 'Hi' })
  const otherId = (other.body as { id: string }).id
  const spaced = await json(chris, 'POST', base, { name: 'Last  \t try', text: 'Hi' })

  expect({
    otherCase: await json(chris, 'POST', base, { name: 'FOLLOW UP', text: 'Hello' }),
    otherSpaces: await json(chris, 'POST', base, { name: 'follow    up', text: 'Hello' }),
    renamedOntoTaken: await json(chris, 'PUT', `${base}/${otherId}`, {
      name: 'Follow Up',
      text: 'Hi'
    }),
    spacedName: (spaced.body as { name: string }).name
  }).toEqual({
    otherCase: {
      body: {
        message: 'A snippet named "FOLLOW UP" already exists in this mailbox. Pick another name.'
      },
      status: 409
    },
    otherSpaces: {
      body: {
        message: 'A snippet named "follow up" already exists in this mailbox. Pick another name.'
      },
      status: 409
    },
    renamedOntoTaken: {
      body: {
        message: 'A snippet named "Follow Up" already exists in this mailbox. Pick another name.'
      },
      status: 409
    },
    spacedName: 'Last try'
  })
})

test('a snippet of another mailbox cannot be changed or deleted through this one', async () => {
  const { json } = await setupOutreach()
  const added = await json(chris, 'POST', '/api/mailboxes/billing@acme.dev/snippets', {
    name: 'Billing',
    text: 'Hi'
  })
  const id = (added.body as { id: string }).id

  await json(chris, 'DELETE', `/api/mailboxes/hello@acme.dev/snippets/${id}`)

  expect({
    changed: await json(chris, 'PUT', `/api/mailboxes/hello@acme.dev/snippets/${id}`, {
      name: 'Mine',
      text: 'Hi'
    }),
    kept: (await json(chris, 'GET', '/api/mailboxes/billing@acme.dev/snippets')).body
  }).toEqual({
    changed: { body: { message: snippetGone }, status: 404 },
    kept: { nextCursor: null, snippets: [snippet({ id, name: 'Billing', text: 'Hi' })] }
  })
})

test('people without access to the mailbox can neither read nor write its snippets', async () => {
  const { json } = await setupOutreach()
  const added = await json(chris, 'POST', '/api/mailboxes/billing@acme.dev/snippets', {
    name: 'Billing',
    text: 'Hi'
  })
  const id = (added.body as { id: string }).id
  const forbidden = { body: { message: noAccessToBilling }, status: 403 }

  expect({
    added: await json(sam, 'POST', '/api/mailboxes/billing@acme.dev/snippets', { name: 'X', text: 'Y' }),
    changed: await json(sam, 'PUT', `/api/mailboxes/billing@acme.dev/snippets/${id}`, { name: 'X', text: 'Y' }),
    deleted: await json(sam, 'DELETE', `/api/mailboxes/billing@acme.dev/snippets/${id}`),
    listed: await json(sam, 'GET', '/api/mailboxes/billing@acme.dev/snippets'),
    stranger: (await json(stranger, 'GET', '/api/mailboxes/billing@acme.dev/snippets')).status
  }).toEqual({
    added: forbidden,
    changed: forbidden,
    deleted: forbidden,
    listed: forbidden,
    stranger: 403
  })
})

test('the snippets of an archived mailbox can be read but not changed', async () => {
  const { archive, json } = await setupOutreach()
  const base = '/api/mailboxes/billing@acme.dev/snippets'
  const added = await json(chris, 'POST', base, { name: 'Billing', text: 'Hi' })
  const id = (added.body as { id: string }).id
  const archived = {
    body: {
      message:
        'billing@acme.dev is archived. Add it back to mail.config.ts and deploy before changing its snippets.'
    },
    status: 422
  }

  await archive('billing@acme.dev')

  expect({
    added: await json(chris, 'POST', base, { name: 'New', text: 'Hi' }),
    changed: await json(chris, 'PUT', `${base}/${id}`, { name: 'New', text: 'Hi' }),
    deleted: await json(chris, 'DELETE', `${base}/${id}`),
    listed: (await json(chris, 'GET', base)).status
  }).toEqual({ added: archived, changed: archived, deleted: archived, listed: 200 })
})

test('purge removes the snippets of the mailbox only', async () => {
  const { archive, json, run, sql } = await setupOutreach()

  await json(chris, 'POST', '/api/mailboxes/billing@acme.dev/snippets', { name: 'A', text: 'Hi' })
  await json(chris, 'POST', '/api/mailboxes/hello@acme.dev/snippets', { name: 'B', text: 'Hi' })
  await archive('billing@acme.dev')
  await run(purgeMailboxAndMail(decodeEmail('billing@acme.dev')))

  expect(
    await sql((client) =>
      client<{ mailbox_address: string }>`SELECT mailbox_address FROM snippets`
    )
  ).toEqual([{ mailbox_address: 'hello@acme.dev' }])
})
