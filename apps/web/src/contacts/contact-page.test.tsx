import { afterEach, describe, expect, it, mock } from 'bun:test'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useLocation } from 'react-router'

import { resetReloadState } from '../api/client'
import { AppRoutes } from '../app'
import type { ContactChange } from '../api/types'
import { jsonResponse, renderWithProviders } from '../test-utils'
import { contact, meWith, pause, refocus, serveApi, writes } from '../threads/test-fixtures'
import type { Call } from '../threads/test-fixtures'
import { forgetUnsaved, loadUnsaved } from '../threads/unsaved-drafts'

const originalFetch = globalThis.fetch
const originalReload = window.location.reload
const noteKey = 'note:hello@acme.dev:ada@outside.com'

afterEach(async () => {
  // Leaving the page makes a last save, which must still reach the mock.
  cleanup()
  await pause(30)
  Reflect.set(globalThis, 'fetch', originalFetch)
  Reflect.set(window.location, 'reload', originalReload)
  resetReloadState()
  forgetUnsaved(noteKey)
  window.sessionStorage.clear()
})

const me = meWith([
  { address: 'hello@acme.dev', state: 'active', unreadCount: 0 },
  { address: 'old@acme.dev', state: 'archived', unreadCount: 0 }
])

// When the note was written, as the page read it.
const seenNote = '2026-11-20T10:00:00.000Z'

const details = {
  contact: contact({ note: 'Met at the fair.', noteUpdatedAt: seenNote }),
  threads: [
    { id: 't2', isRead: false, lastMessageAt: '2026-11-12T09:00:00Z', subject: 'Re: Hello' },
    { id: 't1', isRead: true, lastMessageAt: '2026-11-10T09:00:00Z', subject: 'Hello' }
  ]
}

function Location() {
  const location = useLocation()

  return <p data-testid="location">{`${location.pathname}${location.search}`}</p>
}

function serve(
  update: (change: ContactChange) => Promise<Response> | Response = (change) =>
    jsonResponse({ ...details.contact, ...change })
) {
  return serveApi({
    me,
    respond: (call: Call) => {
      if (/^\/api\/mailboxes\/[^/]+\/contacts\/ada@outside.com$/.test(call.path)) {
        return call.method === 'PUT' ? update(call.body as ContactChange) : jsonResponse(details)
      }

      return undefined
    }
  })
}

function renderPage(route = '/hello@acme.dev/contacts/ada@outside.com') {
  return renderWithProviders(
    <>
      <AppRoutes />
      <Location />
    </>,
    route
  )
}

describe('Contact page', () => {
  it('shows the contact with counts and their threads', async () => {
    serve()
    renderPage()

    expect(await screen.findByRole('heading', { name: 'Ada Lovelace' })).toBeTruthy()
    expect(screen.getByText('ada@outside.com')).toBeTruthy()

    const facts = screen.getByRole('list', { name: 'Facts' })

    expect(
      within(facts)
        .getAllByRole('listitem')
        .map((item) => item.textContent)
        .slice(0, 3)
    ).toEqual(['Wrote firstWe did', 'Sent1', 'Received1'])

    const threads = screen.getByRole('list', { name: 'Threads with Ada Lovelace' })

    expect(
      within(threads)
        .getAllByRole('link')
        .map((link) => [link.textContent?.startsWith('Re: Hello') === true || link.textContent?.startsWith('Hello') === true, link.getAttribute('href')])
    ).toEqual([
      [true, '/hello%40acme.dev/t2'],
      [true, '/hello%40acme.dev/t1']
    ])
  })

  it('saves the status when it is chosen and the note when the field is left', async () => {
    const calls = serve()
    const user = userEvent.setup()

    renderPage()

    await user.selectOptions(await screen.findByLabelText('Status'), 'interested')

    const note = screen.getByLabelText('Note') as HTMLTextAreaElement

    expect(note.value).toEqual('Met at the fair.')

    await user.type(note, ' Call in May.')

    expect(writes(calls)).toEqual(['PUT /api/mailboxes/hello@acme.dev/contacts/ada@outside.com'])

    await user.tab()

    await waitFor(() => {
      expect(screen.getByRole('status', { name: 'Note status' }).textContent).toEqual('Saved')
    })
    expect(
      calls.filter((call) => call.method === 'PUT').map((call) => call.body)
    ).toEqual([{ status: 'interested' }, { note: 'Met at the fair. Call in May.', noteUpdatedAt: seenNote }])
  })

  it('keeps a note that could not be saved and says why', async () => {
    serve((change) =>
      !('note' in change)
        ? jsonResponse({ ...details.contact, ...change })
        : jsonResponse({ message: 'A note can be at most 2,000 characters.' }, 422)
    )

    const user = userEvent.setup()

    renderPage()

    const note = (await screen.findByLabelText('Note')) as HTMLTextAreaElement

    await user.type(note, '!')
    await user.tab()

    await waitFor(() => {
      expect(screen.getByRole('status', { name: 'Note status' }).textContent).toEqual(
        'Not saved. A note can be at most 2,000 characters.'
      )
    })
    expect(note.value).toEqual('Met at the fair.!')
  })

  it('saves typed note text when the page goes away before the save', async () => {
    const calls = serve()
    const user = userEvent.setup()

    renderPage()

    await user.type(await screen.findByLabelText('Note'), ' Call in May.')

    expect(writes(calls)).toEqual([])

    // Gone without the field being left.
    cleanup()

    await waitFor(() => {
      expect(calls.filter((call) => call.method === 'PUT').map((call) => call.body)).toEqual([
        { note: 'Met at the fair. Call in May.', noteUpdatedAt: seenNote }
      ])
    })
  })

  it('keeps note text whose last save failed and offers it when the contact opens again', async () => {
    serve((change) =>
      !('note' in change)
        ? jsonResponse({ ...details.contact, ...change })
        : jsonResponse({ message: 'The server is busy. Try again in a minute.' }, 503)
    )

    const user = userEvent.setup()

    renderPage()

    await user.type(await screen.findByLabelText('Note'), ' Call in May.')
    await user.click(screen.getByRole('link', { name: 'Contacts of hello@acme.dev' }))
    await pause(30)
    cleanup()

    const answer = Promise.withResolvers<undefined>()
    const calls = serve(async (change) => {
      await answer.promise

      return jsonResponse({ ...details.contact, ...change })
    })

    renderPage()

    expect(((await screen.findByLabelText('Note')) as HTMLTextAreaElement).value).toEqual(
      'Met at the fair. Call in May.'
    )
    expect(screen.getByRole('alert').textContent).toEqual(
      'Your last changes to the note could not be saved. The server is busy. Try again in a minute.'
    )

    answer.resolve(undefined)

    // The text is saved again at once, and the notice goes with it.
    await waitFor(() => {
      expect(screen.getByRole('status', { name: 'Note status' }).textContent).toEqual('Saved')
    })
    expect({
      alert: screen.queryByRole('alert'),
      saved: calls.filter((call) => call.method === 'PUT').map((call) => call.body)
    }).toEqual({ alert: null, saved: [{ note: 'Met at the fair. Call in May.', noteUpdatedAt: seenNote }] })
  })

  it('keeps the note when an expired session reloads the page, and offers it after the reload', async () => {
    const reload = mock(() => {})

    Reflect.set(window.location, 'reload', reload)
    serve(() => jsonResponse({}, 401))

    const user = userEvent.setup()

    renderPage()

    await user.type(await screen.findByLabelText('Note'), ' Call in May.')
    await user.tab()

    await waitFor(() => {
      expect(reload).toHaveBeenCalledTimes(1)
    })

    // The reload: a fresh page that reads what sessionStorage kept.
    const stored = window.sessionStorage.getItem('mailbox:unsaved') ?? ''

    cleanup()
    forgetUnsaved(noteKey)
    resetReloadState()
    window.sessionStorage.setItem('mailbox:unsaved', stored)
    loadUnsaved()

    const answer = Promise.withResolvers<undefined>()
    const calls = serve(async (change) => {
      await answer.promise

      return jsonResponse({ ...details.contact, ...change })
    })

    renderPage()

    expect(((await screen.findByLabelText('Note')) as HTMLTextAreaElement).value).toEqual(
      'Met at the fair. Call in May.'
    )
    expect(screen.getByRole('alert').textContent).toEqual(
      'Your last changes to the note could not be saved. Your session expired while you were writing.'
    )

    answer.resolve(undefined)

    await waitFor(() => {
      expect(calls.filter((call) => call.method === 'PUT').map((call) => call.body)).toEqual([
        { note: 'Met at the fair. Call in May.', noteUpdatedAt: seenNote }
      ])
    })
  })

  it('sends the version of the note it saw, and keeps the text when someone else changed it', async () => {
    const changed =
      'Someone else changed this while you were editing. Reload to see their version, then make your change again.'
    let saves = 0
    const calls = serve((change) => {
      saves += 1

      return saves === 1
        ? jsonResponse({ ...details.contact, ...change, noteUpdatedAt: '2026-11-24T10:00:00.000Z' })
        : jsonResponse({ message: changed }, 409)
    })
    const user = userEvent.setup()

    renderPage()

    const note = (await screen.findByLabelText('Note')) as HTMLTextAreaElement

    await user.type(note, ' One.')
    await user.tab()
    await waitFor(() => {
      expect(screen.getByRole('status', { name: 'Note status' }).textContent).toEqual('Saved')
    })
    await user.type(note, ' Two.')
    await user.tab()

    await waitFor(() => {
      expect(screen.getByRole('status', { name: 'Note status' }).textContent).toEqual(
        `Not saved. ${changed}`
      )
    })
    expect({
      sent: calls.filter((call) => call.method === 'PUT').map((call) => call.body),
      value: note.value
    }).toEqual({
      sent: [
        { note: 'Met at the fair. One.', noteUpdatedAt: '2026-11-20T10:00:00.000Z' },
        { note: 'Met at the fair. One. Two.', noteUpdatedAt: '2026-11-24T10:00:00.000Z' }
      ],
      value: 'Met at the fair. One. Two.'
    })
  })

  it('after someone else changed the note, sends nothing more until the page is reloaded and keeps the text and the message', async () => {
    const changed =
      'Someone else changed this while you were editing. Reload to see their version, then make your change again.'
    const calls = serve(() => jsonResponse({ message: changed }, 409))
    const user = userEvent.setup()

    const { unmount } = renderPage()

    const note = (await screen.findByLabelText('Note')) as HTMLTextAreaElement

    await user.type(note, ' One.')
    await user.tab()
    await waitFor(() => {
      expect(screen.getByRole('status', { name: 'Note status' }).textContent).toEqual(
        `Not saved. ${changed}`
      )
    })

    // Typing on, leaving the field, and leaving the page send nothing.
    await user.type(note, ' Two.')
    await user.tab()
    await new Promise((resolve) => {
      setTimeout(resolve, 50)
    })

    const afterTyping = {
      status: screen.getByRole('status', { name: 'Note status' }).textContent,
      value: note.value
    }

    unmount()
    await new Promise((resolve) => {
      setTimeout(resolve, 50)
    })

    expect({
      afterTyping,
      sent: calls.filter((call) => call.method === 'PUT').map((call) => call.body)
    }).toEqual({
      afterTyping: {
        status: `Not saved. ${changed}`,
        value: 'Met at the fair. One. Two.'
      },
      sent: [{ note: 'Met at the fair. One.', noteUpdatedAt: '2026-11-20T10:00:00.000Z' }]
    })
  })

  it('takes a note someone else saved when the page reads the contact again, unless there is typing to save', async () => {
    let served = details

    serveApi({
      me,
      respond: (call: Call) =>
        /^\/api\/mailboxes\/[^/]+\/contacts\/ada@outside.com$/.test(call.path) &&
        call.method === 'GET'
          ? jsonResponse(served)
          : undefined
    })

    const user = userEvent.setup()

    renderPage()

    const note = (await screen.findByLabelText('Note')) as HTMLTextAreaElement
    const theirs = (text: string, at: string) => ({
      ...details,
      contact: { ...details.contact, note: text, noteUpdatedAt: at }
    })

    served = theirs('Sam: call in June.', '2026-11-24T09:00:00.000Z')
    await refocus()

    const afterRefetch = note.value

    // Typing that is not saved yet stays.
    await user.type(note, ' Mine.')
    served = theirs('Sam: call in July.', '2026-11-24T10:00:00.000Z')
    await refocus()

    expect({ afterRefetch, whileTyping: note.value }).toEqual({
      afterRefetch: 'Sam: call in June.',
      whileTyping: 'Sam: call in June. Mine.'
    })
  })

  it('writes to the contact from the mailbox with the address filled in', async () => {
    serve()

    const user = userEvent.setup()

    renderPage()

    await user.click(await screen.findByRole('link', { name: 'Write' }))

    expect(screen.getByTestId('location').textContent).toEqual(
      '/hello%40acme.dev/compose?to=ada%40outside.com'
    )
    expect(
      await screen.findByRole('button', { name: /ada@outside\.com/ })
    ).toBeTruthy()
  })

  it('shows a contact of an archived mailbox without changes', async () => {
    serve()
    renderPage('/old@acme.dev/contacts/ada@outside.com')

    expect(((await screen.findByLabelText('Status')) as HTMLSelectElement).disabled).toEqual(true)
    expect((screen.getByLabelText('Note') as HTMLTextAreaElement).readOnly).toEqual(true)
    expect(screen.queryByRole('link', { name: 'Write' })).toBeNull()
  })

  it('says when the address has no mail with the mailbox', async () => {
    serveApi({ me })
    renderPage('/hello@acme.dev/contacts/nobody@outside.com')

    expect((await screen.findByRole('alert')).textContent).toContain('No mail with this address.')
  })
})
