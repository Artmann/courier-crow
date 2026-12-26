import { afterEach, describe, expect, it } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'

import type { DeliveryProblem } from '../api/types'
import { AppRoutes } from '../app'
import { deliveryProblemText } from '../delivery/delivery-problems'
import { jsonResponse, renderWithProviders } from '../test-utils'
import { ComposeForm } from './compose-form'
import { message, pause, serveApi, summary, thread } from './test-fixtures'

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

describe('A sent message that did not reach everyone', () => {
  const bounced: DeliveryProblem = {
    detail: '550 5.1.1 <b>User unknown</b>',
    isPermanent: true,
    kind: 'bounced',
    occurredAt: '2020-03-01T10:43:00Z',
    recipient: 'kim@lee.co'
  }
  const complained: DeliveryProblem = {
    ...bounced,
    detail: null,
    isPermanent: false,
    kind: 'complained',
    recipient: 'ann@lee.co'
  }

  async function show(deliveryProblems: DeliveryProblem[]) {
    serveApi({
      thread: () =>
        thread({
          messages: [
            message({
              deliveryProblems,
              from: { address: 'hello@acme.dev', name: null },
              sentAt: '2020-03-01T10:42:00Z',
              state: 'sent',
              to: ['sam@lee.co', 'kim@lee.co', 'ann@lee.co']
            })
          ]
        })
    })

    renderWithProviders(<AppRoutes />, '/hello@acme.dev/t1')

    const card = await screen.findByRole('article', { name: /^Message from/ })

    return {
      labels: ['Marked as spam', 'Not delivered', 'Sent'].filter(
        (label) => within(card).queryByText(label) !== null
      ),
      lines: within(card)
        .queryAllByRole('note')
        .flatMap((note) => within(note).getAllByRole('listitem'))
        .map((line) => line.textContent)
    }
  }

  it('names the recipient, says why and shows what the server answered as text', async () => {
    expect(await show([bounced])).toEqual({
      labels: ['Not delivered'],
      lines: [
        'Not delivered to kim@lee.co. The address may not exist or its server refused the mail.550 5.1.1 <b>User unknown</b>'
      ]
    })
  })

  it('says marked as spam when that is all that happened', async () => {
    expect(await show([complained])).toEqual({
      labels: ['Marked as spam'],
      lines: ['ann@lee.co marked this message as spam. Cloudflare now blocks mail to this address.']
    })
  })

  it('says not delivered when one bounced and another marked it as spam', async () => {
    expect((await show([complained, bounced])).labels).toEqual(['Not delivered'])
  })

  it('stays open when newer mail follows it, so the reason is seen', async () => {
    serveApi({
      thread: () =>
        thread({
          messages: [
            message({ deliveryProblems: [bounced], id: 'm1', state: 'sent' }),
            message({ deliveryProblems: [], id: 'm2', state: 'sent' }),
            message({ id: 'm3' })
          ]
        })
    })

    renderWithProviders(<AppRoutes />, '/hello@acme.dev/t1')

    const cards = await screen.findAllByRole('article')

    expect(
      cards.map((card) => ({
        isOpen: within(card).queryByRole('button', { name: 'Details' }) !== null,
        notes: within(card).queryAllByRole('note').length
      }))
    ).toEqual([
      { isOpen: true, notes: 1 },
      { isOpen: false, notes: 0 },
      { isOpen: true, notes: 0 }
    ])
  })

  it('shows up in the conversation that is open when the list says it became unread', async () => {
    let hasBounced = false

    const calls = serveApi({
      thread: () =>
        thread({
          isRead: !hasBounced,
          messages: [message({ deliveryProblems: hasBounced ? [bounced] : [], state: 'sent' })]
        }),
      threads: () => [summary({ isRead: !hasBounced })]
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })

    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/hello@acme.dev/t1']}>
          <AppRoutes />
        </MemoryRouter>
      </QueryClientProvider>
    )

    const card = await screen.findByRole('article')

    await screen.findByText('Sam Lee', { selector: 'a *' })
    expect(within(card).queryByText('Sent')).not.toBeNull()

    hasBounced = true
    await queryClient.invalidateQueries({ queryKey: ['threads'] })

    expect(await screen.findByText('Not delivered')).not.toBeNull()
    expect(screen.queryAllByRole('note').length).toEqual(1)
    // It stays unread until the person opens it again.
    expect(calls.filter((call) => call.path.endsWith('/flags'))).toEqual([])
  })

  it('says sent and shows no note without problems', async () => {
    expect(await show([])).toEqual({ labels: ['Sent'], lines: [] })
  })

  it.each([
    [
      bounced,
      'Not delivered to kim@lee.co. The address may not exist or its server refused the mail.'
    ],
    [
      { ...bounced, isPermanent: false },
      'Not delivered to kim@lee.co. Its server did not take the mail after several tries.'
    ],
    [
      { ...bounced, kind: 'complained' as const },
      'kim@lee.co marked this message as spam. Cloudflare now blocks mail to this address.'
    ],
    [
      { ...bounced, kind: 'blocked' as const },
      'Not delivered to kim@lee.co. Cloudflare blocks mail to this address because earlier mail to it bounced or was marked as spam.'
    ],
    [
      { ...bounced, kind: 'failed' as const },
      'Not delivered to kim@lee.co. Cloudflare could not deliver the mail.'
    ]
  ])('explains $kind', (problem, text) => {
    expect(deliveryProblemText(problem)).toEqual(text)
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
