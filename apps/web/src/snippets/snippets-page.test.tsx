import { afterEach, describe, expect, it } from 'bun:test'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { AppRoutes } from '../app'
import type { Snippet } from '../api/types'
import { jsonResponse, renderWithProviders } from '../test-utils'
import { meWith, serveApi, writes } from '../threads/test-fixtures'
import type { Call } from '../threads/test-fixtures'

const originalFetch = globalThis.fetch

afterEach(() => {
  cleanup()
  Reflect.set(globalThis, 'fetch', originalFetch)
})

const intro: Snippet = {
  createdAt: '2026-11-20T10:00:00Z',
  createdBy: 'sam@acme.dev',
  id: 's1',
  name: 'Intro',
  text: 'Hi {{firstName}},\nI am {{myName}}.',
  updatedAt: '2026-11-20T10:00:00Z',
  updatedBy: 'sam@acme.dev'
}

const me = meWith([
  { address: 'hello@acme.dev', state: 'active', unreadCount: 0 },
  { address: 'old@acme.dev', state: 'archived', unreadCount: 0 }
])

function serve(respond: (call: Call) => Response | undefined = () => undefined) {
  return serveApi({ me, respond, snippets: [intro] })
}

function renderPage(route = '/hello@acme.dev/snippets') {
  return renderWithProviders(<AppRoutes />, route)
}

describe('Snippets page', () => {
  it('lists the snippets of the mailbox and adds one', async () => {
    const calls = serve((call) =>
      call.method === 'POST'
        ? jsonResponse({ ...intro, id: 's2', name: 'Pricing', text: 'From 10 EUR.' })
        : undefined
    )
    const user = userEvent.setup()

    renderPage()

    const list = await screen.findByRole('list', { name: 'Snippets' })

    expect(within(list).getByRole('heading', { name: 'Intro' })).toBeTruthy()
    expect(within(list).getByText(/I am \{\{myName\}\}\./)).toBeTruthy()

    await user.click(screen.getByRole('button', { name: 'Add snippet' }))

    const form = screen.getByRole('form', { name: 'New snippet' })

    await user.type(within(form).getByLabelText('Name'), ' Pricing ')
    await user.type(within(form).getByLabelText('Text'), 'From 10 EUR.')
    await user.click(within(form).getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(screen.queryByRole('form', { name: 'New snippet' })).toBeNull()
    })
    expect(calls.filter((call) => call.method === 'POST')).toEqual([
      {
        body: { name: 'Pricing', text: 'From 10 EUR.' },
        method: 'POST',
        path: '/api/mailboxes/hello@acme.dev/snippets'
      }
    ])
  })

  it('checks the name before saving and shows what the API refuses', async () => {
    const calls = serve((call) =>
      call.method === 'PUT'
        ? jsonResponse(
            {
              message:
                'A snippet named "Pricing" already exists in this mailbox. Pick another name.'
            },
            409
          )
        : undefined
    )
    const user = userEvent.setup()

    renderPage()

    await user.click(await screen.findByRole('button', { name: 'Edit Intro' }))

    const form = screen.getByRole('form', { name: 'Edit Intro' })
    const name = within(form).getByLabelText('Name')

    expect((name as HTMLInputElement).value).toEqual('Intro')

    await user.clear(name)
    await user.click(within(form).getByRole('button', { name: 'Save' }))

    expect(within(form).getByText('Give the snippet a name.')).toBeTruthy()
    expect(writes(calls)).toEqual([])

    await user.type(name, 'Pricing')
    await user.click(within(form).getByRole('button', { name: 'Save' }))

    expect(
      (await within(form).findByRole('alert')).textContent
    ).toEqual('A snippet named "Pricing" already exists in this mailbox. Pick another name.')
    expect(writes(calls)).toEqual(['PUT /api/mailboxes/hello@acme.dev/snippets/s1'])
  })

  it('sends the version it opened and keeps the text when someone else changed the snippet', async () => {
    const changed =
      'Someone else changed this while you were editing. Reload to see their version, then make your change again.'
    const calls = serve((call) =>
      call.method === 'PUT' ? jsonResponse({ message: changed }, 409) : undefined
    )
    const user = userEvent.setup()

    renderPage()

    await user.click(await screen.findByRole('button', { name: 'Edit Intro' }))

    const form = screen.getByRole('form', { name: 'Edit Intro' })
    const text = within(form).getByLabelText('Text') as HTMLTextAreaElement

    await user.clear(text)
    await user.type(text, 'My words')
    await user.click(within(form).getByRole('button', { name: 'Save' }))

    expect({
      alert: (await within(form).findByRole('alert')).textContent,
      sent: calls.filter((call) => call.method === 'PUT').map((call) => call.body),
      text: (within(screen.getByRole('form', { name: 'Edit Intro' })).getByLabelText(
        'Text'
      ) as HTMLTextAreaElement).value
    }).toEqual({
      alert: changed,
      sent: [{ name: 'Intro', text: 'My words', updatedAt: '2026-11-20T10:00:00Z' }],
      text: 'My words'
    })
  })

  it('deletes a snippet only after the question', async () => {
    const calls = serve((call) =>
      call.method === 'DELETE' ? new Response(null, { status: 204 }) : undefined
    )
    const user = userEvent.setup()

    renderPage()

    await user.click(await screen.findByRole('button', { name: 'Delete Intro' }))

    const dialog = screen.getByRole('dialog', { name: 'Delete the snippet “Intro”?' })

    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))

    expect(writes(calls)).toEqual([])

    await user.click(screen.getByRole('button', { name: 'Delete Intro' }))
    await user.click(
      within(screen.getByRole('dialog', { name: 'Delete the snippet “Intro”?' })).getByRole(
        'button',
        { name: 'Delete' }
      )
    )

    await waitFor(() => {
      expect(writes(calls)).toEqual(['DELETE /api/mailboxes/hello@acme.dev/snippets/s1'])
    })
  })

  it('shows the snippets of an archived mailbox without changes', async () => {
    serve()
    renderPage('/old@acme.dev/snippets')

    expect(await screen.findByRole('heading', { name: 'Intro' })).toBeTruthy()
    expect(
      screen.getByText('old@acme.dev is archived. Its snippets can be read but not changed.')
    ).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Add snippet' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Edit Intro' })).toBeNull()
  })

  it('opens under the stored spelling of the address and says when there is no access', async () => {
    serve()
    renderPage('/nobody@acme.dev/snippets')

    expect(
      (await screen.findByRole('alert')).textContent
    ).toEqual(
      'You do not have access to nobody@acme.dev. Ask the owner to add you to that mailbox in mail.config.ts.'
    )
  })
})
