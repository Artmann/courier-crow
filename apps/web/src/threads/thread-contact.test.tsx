import { afterEach, describe, expect, it } from 'bun:test'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import { useLocation } from 'react-router'

import { AppRoutes } from '../app'
import { jsonResponse, renderWithProviders } from '../test-utils'
import { ComposeForm } from './compose-form'
import { contact, message, pause, serveApi, thread } from './test-fixtures'

const originalFetch = globalThis.fetch

afterEach(async () => {
  cleanup()
  await pause(30)
  Reflect.set(globalThis, 'fetch', originalFetch)
  window.sessionStorage.clear()
})

function Location() {
  return <p data-testid="location">{useLocation().pathname}</p>
}

describe('Contacts in the thread view', () => {
  it('shows the status of an outside sender next to their name and links their contact page', async () => {
    serveApi({
      respond: (call) =>
        call.path === '/api/mailboxes/hello@acme.dev/contacts/sam@lee.co'
          ? jsonResponse({
              contact: contact({ address: 'sam@lee.co', name: 'Sam Lee', status: 'interested' }),
              threads: []
            })
          : undefined,
      thread: () => thread({ messages: [message()] })
    })

    renderWithProviders(
      <>
        <AppRoutes />
        <Location />
      </>,
      '/hello@acme.dev/t1'
    )

    const card = await screen.findByRole('article', { name: 'Message from Sam Lee' })

    await waitFor(() => {
      expect(within(card).getByText('Interested')).toBeTruthy()
    })
    expect(
      within(card).getByRole('link', { name: 'Contact page of Sam Lee' }).getAttribute('href')
    ).toEqual('/hello%40acme.dev/contacts/sam%40lee.co')
  })

  it('labels an automatic reply and list mail, and only those', async () => {
    serveApi({
      thread: () =>
        thread({
          messages: [
            message({ automatic: 'reply', id: 'm1', text: 'I am out of the office.' }),
            message({ automatic: 'list', id: 'm2', text: 'This week on the list.' }),
            message({ id: 'm3', text: 'Back now.' })
          ]
        })
    })

    renderWithProviders(<AppRoutes />, '/hello@acme.dev/t1')

    const cards = await screen.findAllByRole('article', { name: 'Message from Sam Lee' })

    expect(
      cards.map((card) => ({
        automaticReply: within(card).queryByText('Automatic reply') !== null,
        listMail: within(card).queryByText('List mail') !== null
      }))
    ).toEqual([
      { automaticReply: true, listMail: false },
      { automaticReply: false, listMail: true },
      { automaticReply: false, listMail: false }
    ])
  })

  it('shows no contact link for an address the mailbox has no contact for', async () => {
    serveApi({ thread: () => thread({ messages: [message()] }) })

    renderWithProviders(<AppRoutes />, '/hello@acme.dev/t1')

    const card = await screen.findByRole('article', { name: 'Message from Sam Lee' })

    await pause(50)

    expect(within(card).queryByRole('link', { name: /Contact page/ })).toBeNull()
  })
})

describe('The volume notice in compose', () => {
  function renderForm() {
    renderWithProviders(
      <ComposeForm
        delayInMilliseconds={20}
        from="hello@acme.dev"
        initialValues={{ cc: [], subject: '', text: '', to: [] }}
        isFromFixed={false}
        mailboxes={['hello@acme.dev']}
        onClose={() => undefined}
        onConflict={() => undefined}
        onDiscarded={() => undefined}
        onSent={() => undefined}
        recoveryKey="test"
      />
    )
  }

  const notice =
    "This mailbox has written to 20 new people today. Cloudflare's mail sending is not meant for bulk cold mail; many of these in a day can get sending suspended."

  it('shows from 20 new addresses a day', async () => {
    serveApi({
      respond: (call) =>
        call.path.endsWith('/outreach-today') ? jsonResponse({ newAddressesToday: 20 }) : undefined
    })
    renderForm()

    expect(await screen.findByText(notice)).toBeTruthy()
  })

  it('does not show below 20', async () => {
    const calls = serveApi({
      respond: (call) =>
        call.path.endsWith('/outreach-today') ? jsonResponse({ newAddressesToday: 19 }) : undefined
    })

    renderForm()

    await waitFor(() => {
      expect(calls.some((call) => call.path.endsWith('/outreach-today'))).toEqual(true)
    })
    await pause(30)

    expect(screen.queryByText(/new people today/)).toBeNull()
  })
})
