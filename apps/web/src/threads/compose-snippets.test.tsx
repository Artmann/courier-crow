import { afterEach, describe, expect, it } from 'bun:test'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { resetReloadState } from '../api/client'
import type { Snippet } from '../api/types'
import { jsonResponse, renderWithProviders } from '../test-utils'
import { ComposeForm } from './compose-form'
import { forgetUnsaved } from './unsaved-drafts'
import { outgoing, pause, serveApi, writes } from './test-fixtures'

const originalFetch = globalThis.fetch

afterEach(async () => {
  cleanup()
  await pause(30)
  Reflect.set(globalThis, 'fetch', originalFetch)
  resetReloadState()
  forgetUnsaved('test')
  window.sessionStorage.clear()
})

function snippet(overrides: Partial<Snippet>): Snippet {
  return {
    createdAt: '2026-11-20T10:00:00Z',
    createdBy: 'sam@acme.dev',
    id: 's1',
    name: 'Intro',
    text: 'Hi {{firstName}},\n\nI am {{myName}}.',
    updatedAt: '2026-11-20T10:00:00Z',
    updatedBy: 'sam@acme.dev',
    ...overrides
  }
}

const snippets = [
  snippet({}),
  snippet({ id: 's2', name: 'Pricing', text: 'Our prices start at 10 EUR, {{name}}.' }),
  snippet({ id: 's3', name: 'Follow up', text: 'Any thoughts, {{firstName}}? {{company}}' })
]

// Serves the snippets of hello@acme.dev, filtered like the API does, and the
// contact of ada@outside.com when `knownContact` is true.
function serve(options: { contactAnswered?: Promise<unknown>; knownContact?: boolean } = {}) {
  return serveApi({
    respond: async (call) => {
      if (call.method === 'GET' && call.path === '/api/mailboxes/hello@acme.dev/snippets') {
        return undefined
      }

      if (call.method === 'GET' && call.path.startsWith('/api/mailboxes/hello@acme.dev/contacts/')) {
        await options.contactAnswered

        return options.knownContact === true
          ? jsonResponse({
              contact: { address: 'ada@outside.com', name: 'Ada Lovelace' },
              threads: []
            })
          : jsonResponse(
              { message: 'ada@outside.com has not written to or been written from this mailbox.' },
              404
            )
      }

      if (call.method === 'POST' && call.path === '/api/mailboxes/hello@acme.dev/drafts') {
        return jsonResponse(outgoing({ id: 'd1' }))
      }

      if (call.method === 'PUT' && call.path === '/api/drafts/d1') {
        return jsonResponse(outgoing({ id: 'd1' }))
      }

      if (call.method === 'POST' && call.path === '/api/drafts/d1/send') {
        return jsonResponse(outgoing({ id: 'd1', state: 'sent' }))
      }

      return undefined
    },
    snippets
  })
}

function renderForm(to: string[] = ['ada@outside.com']) {
  const sent: string[] = []

  renderWithProviders(
    <ComposeForm
      delayInMilliseconds={20}
      from="hello@acme.dev"
      initialValues={{ cc: [], subject: 'Hello', text: '', to }}
      isFromFixed={false}
      mailboxes={['hello@acme.dev']}
      onClose={() => undefined}
      onConflict={() => undefined}
      onDiscarded={() => undefined}
      onSent={(result) => {
        sent.push(result.id)
      }}
      recoveryKey="test"
    />
  )

  return { sent }
}

function message(): HTMLTextAreaElement {
  return screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement
}

describe('Snippets in compose', () => {
  it('opens with the Snippets button and inserts the picked one at the cursor, filled in', async () => {
    serve({ knownContact: true })
    renderForm()

    const user = userEvent.setup()

    await user.type(message(), 'Before. After.')
    message().setSelectionRange(8, 8)
    await user.click(screen.getByRole('button', { name: 'Snippets' }))

    const search = await screen.findByRole('combobox', { name: 'Find a snippet' })
    const list = screen.getByRole('listbox', { name: 'Snippets' })

    await waitFor(() => {
      expect(within(list).getAllByRole('option').map((option) => option.textContent)).toEqual([
        'IntroHi {{firstName}},',
        'PricingOur prices start at 10 EUR, {{name}}.',
        'Follow upAny thoughts, {{firstName}}? {{company}}'
      ])
    })
    expect(document.activeElement).toBe(search)

    await user.keyboard('{ArrowDown}{Enter}')

    await waitFor(() => {
      expect(message().value).toEqual('Before. Our prices start at 10 EUR, Ada Lovelace.After.')
    })
    expect(screen.queryByRole('listbox', { name: 'Snippets' })).toBeNull()
    expect(document.activeElement).toBe(message())
  })

  it('opens when / is typed at the start of a line, filters as you type and replaces the /', async () => {
    const calls = serve({ knownContact: true })

    renderForm()

    const user = userEvent.setup()

    await user.type(message(), 'Hello,{Enter}/')

    const search = await screen.findByRole('combobox', { name: 'Find a snippet' })

    await user.type(search, 'pric')

    await waitFor(() => {
      expect(
        within(screen.getByRole('listbox', { name: 'Snippets' }))
          .getAllByRole('option')
          .map((option) => option.getAttribute('aria-selected'))
      ).toEqual(['true'])
    })
    expect(search.getAttribute('aria-activedescendant')).toEqual(
      within(screen.getByRole('listbox', { name: 'Snippets' })).getByRole('option').id
    )

    await user.keyboard('{Enter}')

    await waitFor(() => {
      expect(message().value).toEqual('Hello,\nOur prices start at 10 EUR, Ada Lovelace.')
    })
    expect(
      calls
        .filter((call) => call.path.endsWith('/snippets'))
        .map((call) => call.method)
    ).not.toContain('POST')
  })

  it('does not open for a / inside a line, and Escape closes and keeps what was typed', async () => {
    serve()
    renderForm()

    const user = userEvent.setup()

    await user.type(message(), 'a/b')

    expect(screen.queryByRole('combobox', { name: 'Find a snippet' })).toBeNull()

    await user.type(message(), '{Enter}/')
    await screen.findByRole('combobox', { name: 'Find a snippet' })
    await user.keyboard('{Escape}')

    await waitFor(() => {
      expect(document.activeElement).toBe(message())
    })
    expect(screen.queryByRole('listbox', { name: 'Snippets' })).toBeNull()
    expect(message().value).toEqual('a/b\n/')
  })

  it('leaves unknown placeholders, highlights them and asks before sending', async () => {
    const calls = serve({ knownContact: false })
    const { sent } = renderForm()

    const user = userEvent.setup()

    await user.type(message(), '/')
    await screen.findByRole('combobox', { name: 'Find a snippet' })
    await waitFor(() => {
      expect(
        within(screen.getByRole('listbox', { name: 'Snippets' })).getAllByRole('option')
      ).toHaveLength(3)
    })
    await user.keyboard('{Enter}')

    await waitFor(() => {
      expect(message().value).toEqual('Hi {{firstName}},\n\nI am Sam.')
    })

    // Skipping the question leaves the placeholder as it is.
    await user.click(await screen.findByRole('button', { name: 'Skip' }))

    expect(screen.queryByLabelText('What is their name?')).toBeNull()
    expect(screen.getByText('Fill in the highlighted parts before sending.')).toBeTruthy()
    expect(
      [...document.querySelectorAll('mark[data-placeholder]')].map((mark) => mark.textContent)
    ).toEqual(['{{firstName}}'])

    await user.click(screen.getByRole('button', { name: 'Send' }))

    const dialog = await screen.findByRole('dialog', { name: 'Send with a placeholder?' })

    expect(within(dialog).getByText('This message still contains {{firstName}}. Send it anyway?')).toBeTruthy()

    await user.click(within(dialog).getByRole('button', { name: 'Keep editing' }))
    await pause(50)

    expect(writes(calls)).not.toContain('POST /api/drafts/d1/send')

    await user.click(screen.getByRole('button', { name: 'Send' }))
    await user.click(
      within(await screen.findByRole('dialog', { name: 'Send with a placeholder?' })).getByRole(
        'button',
        { name: 'Send anyway' }
      )
    )

    await waitFor(() => {
      expect(sent).toEqual(['d1'])
    })
  })

  it('asks before Ctrl or Cmd and Enter send a message with a placeholder left', async () => {
    const calls = serve()

    renderForm()

    const user = userEvent.setup()

    for (const modifier of ['Control', 'Meta']) {
      await user.type(message(), `{{{{company}} {${modifier}>}{Enter}{/${modifier}}`)

      const dialog = await screen.findByRole('dialog', { name: 'Send with a placeholder?' })

      expect(within(dialog).getByText('This message still contains {{company}}. Send it anyway?')).toBeTruthy()

      await user.click(within(dialog).getByRole('button', { name: 'Keep editing' }))
    }

    await pause(50)

    expect(writes(calls)).not.toContain('POST /api/drafts/d1/send')
  })

  it('closes the list before it looks up the name, so a second Enter inserts nothing', async () => {
    const answer = Promise.withResolvers<undefined>()

    serve({ contactAnswered: answer.promise, knownContact: true })
    renderForm()

    const user = userEvent.setup()

    await user.type(message(), '/')
    await screen.findByRole('combobox', { name: 'Find a snippet' })
    await waitFor(() => {
      expect(
        within(screen.getByRole('listbox', { name: 'Snippets' })).getAllByRole('option')
      ).toHaveLength(3)
    })
    await user.keyboard('{ArrowDown}{Enter}{Enter}')

    expect(screen.queryByRole('listbox', { name: 'Snippets' })).toBeNull()

    answer.resolve(undefined)

    await waitFor(() => {
      expect(message().value).toEqual('Our prices start at 10 EUR, Ada Lovelace.')
    })
    await pause(30)

    expect(message().value).toEqual('Our prices start at 10 EUR, Ada Lovelace.')
  })

  it('asks for the name a snippet needs when the recipient has none, and fills only the inserted text', async () => {
    const calls = serve({ knownContact: false })

    renderForm()

    const user = userEvent.setup()

    await user.type(message(), 'Dear {{{{firstName}},{Enter}/')
    await screen.findByRole('combobox', { name: 'Find a snippet' })
    await waitFor(() => {
      expect(
        within(screen.getByRole('listbox', { name: 'Snippets' })).getAllByRole('option')
      ).toHaveLength(3)
    })
    await user.keyboard('{ArrowDown}{ArrowDown}{Enter}')

    const name = await screen.findByLabelText('What is their name?')

    await user.type(name, 'Ada Lovelace{Enter}')

    await waitFor(() => {
      expect(message().value).toEqual('Dear {{firstName}},\nAny thoughts, Ada? {{company}}')
    })
    expect({
      prompt: screen.queryByLabelText('What is their name?'),
      writesToContacts: writes(calls).filter((write) => write.includes('/contacts/'))
    }).toEqual({ prompt: null, writesToContacts: [] })
  })

  it('does not ask for a name it knows', async () => {
    serve({ knownContact: true })
    renderForm()

    const user = userEvent.setup()

    await user.click(screen.getByRole('button', { name: 'Snippets' }))
    await screen.findByRole('combobox', { name: 'Find a snippet' })
    await waitFor(() => {
      expect(
        within(screen.getByRole('listbox', { name: 'Snippets' })).getAllByRole('option')
      ).toHaveLength(3)
    })
    await user.keyboard('{ArrowDown}{ArrowDown}{Enter}')

    await waitFor(() => {
      expect(message().value).toEqual('Any thoughts, Ada? {{company}}')
    })
    await pause(30)

    expect(screen.queryByLabelText('What is their name?')).toBeNull()
  })

  it('says when the mailbox has no snippets, with a link to add some', async () => {
    serveApi({ snippets: [] })
    renderForm()

    const user = userEvent.setup()

    await user.click(screen.getByRole('button', { name: 'Snippets' }))

    expect(await screen.findByText('This mailbox has no snippets yet.', { exact: false })).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Add snippets' }).getAttribute('href')).toEqual(
      '/hello%40acme.dev/snippets'
    )
  })
})
