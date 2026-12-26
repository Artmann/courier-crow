import { afterEach, describe, expect, it } from 'bun:test'
import { cleanup, screen, waitFor, within } from '@testing-library/react'

import { AppRoutes } from '../app'
import { jsonResponse, renderWithProviders } from '../test-utils'
import { ComposeForm } from './compose-form'
import { message, pause, serveApi, thread } from './test-fixtures'

const originalFetch = globalThis.fetch

afterEach(async () => {
  cleanup()
  await pause(30)
  Reflect.set(globalThis, 'fetch', originalFetch)
  window.sessionStorage.clear()
})

describe('Automatic mail in the thread view', () => {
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
})

describe('The sender warning', () => {
  it.each([
    { authentication: null, isShown: false },
    { authentication: { dkim: 'fail', dmarc: 'fail', spf: 'pass' }, isShown: true },
    { authentication: { dkim: 'pass', dmarc: 'pass', spf: 'fail' }, isShown: false },
    { authentication: { dkim: null, dmarc: null, spf: 'softfail' }, isShown: true },
    { authentication: { dkim: 'pass', dmarc: 'none', spf: 'fail' }, isShown: false },
    { authentication: { dkim: null, dmarc: 'temperror', spf: 'temperror' }, isShown: false }
  ])('for $authentication is shown: $isShown', async ({ authentication, isShown }) => {
    serveApi({ thread: () => thread({ messages: [message({ authentication })] }) })

    renderWithProviders(<AppRoutes />, '/hello@acme.dev/t1')

    const card = await screen.findByRole('article', { name: 'Message from Sam Lee' })

    expect(within(card).queryByText(/it failed the sender checks/) !== null).toEqual(isShown)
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
