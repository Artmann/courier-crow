import { afterEach, describe, expect, it } from 'bun:test'
import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useLocation } from 'react-router'

import type { UploadFile } from '../api/actions'
import { AppRoutes } from '../app'
import { jsonResponse, renderWithProviders } from '../test-utils'
import { ComposeForm } from './compose-form'
import {
  meWith,
  outgoing,
  pause,
  serveApi,
  thread,
  writes
} from './test-fixtures'

const originalFetch = globalThis.fetch
const mebibyte = 1024 * 1024

afterEach(() => {
  // Unmounting can start a last save, which must still reach the mock.
  cleanup()
  Reflect.set(globalThis, 'fetch', originalFetch)
})

function Location() {
  return <p data-testid="location">{useLocation().pathname}</p>
}

function renderPage(route = '/hello@acme.dev/compose') {
  return renderWithProviders(
    <>
      <AppRoutes />
      <Location />
    </>,
    route
  )
}

type FormOverrides = Partial<Parameters<typeof ComposeForm>[0]>

function renderForm(overrides: FormOverrides = {}) {
  const events = { closed: 0, conflicts: [] as string[], sent: [] as string[] }

  const view = renderWithProviders(
    <ComposeForm
      delayInMilliseconds={20}
      from="hello@acme.dev"
      initialValues={{ cc: [], subject: '', text: '', to: [] }}
      isFromFixed={false}
      mailboxes={['hello@acme.dev', 'billing@acme.dev']}
      onClose={() => {
        events.closed += 1
      }}
      onConflict={(message) => {
        events.conflicts.push(message)
      }}
      onSent={(result) => {
        events.sent.push(result.id)
      }}
      {...overrides}
    />
  )

  return { events, ...view }
}

function bigFile(name: string, size: number) {
  const file = new File(['x'], name, { type: 'application/octet-stream' })

  Object.defineProperty(file, 'size', { value: size })

  return file
}

describe('Compose page', () => {
  it('lists only the active mailboxes of the reader under From', async () => {
    serveApi({
      me: meWith([
        { address: 'hello@acme.dev', state: 'active', unreadCount: 0 },
        { address: 'billing@acme.dev', state: 'active', unreadCount: 0 },
        { address: 'old@acme.dev', state: 'archived', unreadCount: 0 }
      ])
    })

    renderPage()

    const from = (await screen.findByLabelText('From')) as HTMLSelectElement

    expect([...from.options].map((option) => option.value)).toEqual([
      'hello@acme.dev',
      'billing@acme.dev'
    ])
    expect(from.value).toEqual('hello@acme.dev')
    expect(from.disabled).toEqual(false)
  })

  it('sends from the first active mailbox when the current one is archived', async () => {
    serveApi({
      me: meWith([
        { address: 'old@acme.dev', state: 'archived', unreadCount: 0 },
        { address: 'hello@acme.dev', state: 'active', unreadCount: 0 }
      ])
    })

    renderPage('/old@acme.dev/compose')

    expect(((await screen.findByLabelText('From')) as HTMLSelectElement).value).toEqual(
      'hello@acme.dev'
    )
  })

  it('shows a message and posts nothing when there is no recipient', async () => {
    const user = userEvent.setup()
    const calls = serveApi()

    renderPage()

    await user.click(await screen.findByRole('button', { name: 'Send' }))

    expect(await screen.findByText('Add at least one recipient before sending.')).not.toBeNull()
    expect(writes(calls)).toEqual([])
  })

  it('turns typed addresses into chips and says which value is not an address', async () => {
    const user = userEvent.setup()

    serveApi()

    renderPage()

    const to = await screen.findByLabelText('To')

    await user.type(to, 'sam,')

    expect(
      screen.getByText('"sam" is not a valid email address. Check it and try again.')
    ).not.toBeNull()
    expect((to as HTMLInputElement).value).toEqual('sam')

    await user.clear(to)
    await user.type(to, 'sam@lee.co{Enter}')

    expect(screen.getByRole('button', { name: 'Remove sam@lee.co from To' })).not.toBeNull()
    expect((to as HTMLInputElement).value).toEqual('')

    await user.type(to, 'ana@lee.co, bo@lee.co')
    await user.tab()

    expect(screen.getByRole('button', { name: 'Remove ana@lee.co from To' })).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Remove bo@lee.co from To' })).not.toBeNull()

    await user.click(screen.getByRole('button', { name: 'Remove ana@lee.co from To' }))

    expect(screen.queryByRole('button', { name: 'Remove ana@lee.co from To' })).toBeNull()
  })

  it('does not send while the address in the input is not valid', async () => {
    const user = userEvent.setup()
    const calls = serveApi()

    renderPage()

    await user.type(await screen.findByLabelText('To'), 'sam')
    await user.click(screen.getByRole('button', { name: 'Send' }))

    expect(
      await screen.findByText('"sam" is not a valid email address. Check it and try again.')
    ).not.toBeNull()
    expect(writes(calls)).toEqual([])
  })

  it('creates the draft, sends it and opens the new thread with a confirmation', async () => {
    const user = userEvent.setup()

    const calls = serveApi({
      respond: (call) => {
        if (call.method === 'POST' && call.path === '/api/mailboxes/hello@acme.dev/drafts') {
          return jsonResponse(outgoing({ threadId: 't9' }))
        }

        if (call.method === 'PUT') {
          return jsonResponse(outgoing({ threadId: 't9' }))
        }

        if (call.path === '/api/drafts/d1/send') {
          return jsonResponse(outgoing({ state: 'sent', threadId: 't9' }))
        }

        return undefined
      },
      thread: () => thread({ id: 't9', subject: 'Hello there' })
    })

    renderPage()

    await user.type(await screen.findByLabelText('To'), 'sam@lee.co{Enter}')
    await user.type(screen.getByLabelText('Subject'), 'Hello there')
    await user.type(screen.getByLabelText('Message'), 'Hi Sam')
    await user.click(screen.getByRole('button', { name: 'Send' }))

    expect(await screen.findByRole('heading', { name: 'Hello there' })).not.toBeNull()
    expect(screen.getByTestId('location').textContent).toEqual('/hello%40acme.dev/t9')
    expect(screen.getByText('Sent.')).not.toBeNull()
    expect(writes(calls)).toEqual([
      'POST /api/mailboxes/hello@acme.dev/drafts',
      'PUT /api/drafts/d1',
      'POST /api/drafts/d1/send'
    ])
    expect(calls.find((call) => call.method === 'PUT')?.body).toEqual({
      attachmentIds: [],
      cc: [],
      subject: 'Hello there',
      text: 'Hi Sam',
      to: ['sam@lee.co']
    })
  })

  it('disables Send while a send is in flight', async () => {
    const user = userEvent.setup()
    let finish: (response: Response) => void = () => undefined

    serveApi({
      respond: (call) => {
        if (call.method === 'POST' && call.path.endsWith('/drafts')) {
          return jsonResponse(outgoing({ threadId: 't9' }))
        }

        if (call.path === '/api/drafts/d1/send') {
          return new Promise<Response>((resolve) => {
            finish = resolve
          })
        }

        return undefined
      },
      thread: () => thread({ id: 't9' })
    })

    renderPage()

    await user.type(await screen.findByLabelText('To'), 'sam@lee.co{Enter}')

    const send = screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement

    await waitFor(() => {
      expect(send.disabled).toEqual(false)
    })

    await user.click(send)

    await waitFor(() => {
      expect(send.disabled).toEqual(true)
    })
    expect(screen.getByText('Sending…')).not.toBeNull()

    finish(jsonResponse(outgoing({ state: 'sent', threadId: 't9' })))

    expect(await screen.findByText('Sent.')).not.toBeNull()
  })

  it('sends with Ctrl+Enter', async () => {
    const user = userEvent.setup()

    const calls = serveApi({
      respond: (call) => {
        if (call.method !== 'GET' && !call.path.endsWith('/send')) {
          return jsonResponse(outgoing({ threadId: 't9' }))
        }

        if (call.path === '/api/drafts/d1/send') {
          return jsonResponse(outgoing({ state: 'sent', threadId: 't9' }))
        }

        return undefined
      },
      thread: () => thread({ id: 't9' })
    })

    renderPage()

    await user.type(await screen.findByLabelText('To'), 'sam@lee.co{Enter}')
    await user.type(screen.getByLabelText('Message'), 'Hi{Control>}{Enter}{/Control}')

    await waitFor(() => {
      expect(writes(calls)).toContain('POST /api/drafts/d1/send')
    })
  })

  it('shows the error of a send that is refused and keeps the form', async () => {
    const user = userEvent.setup()

    serveApi({
      respond: (call) => {
        if (call.method === 'POST' && call.path.endsWith('/drafts')) {
          return jsonResponse(outgoing())
        }

        if (call.path === '/api/drafts/d1/send') {
          return jsonResponse(
            { message: 'This message has 62 recipients. The limit is 50. Remove some recipients or send it in two parts.' },
            422
          )
        }

        return undefined
      }
    })

    renderPage()

    await user.type(await screen.findByLabelText('To'), 'sam@lee.co{Enter}')
    await user.click(screen.getByRole('button', { name: 'Send' }))

    expect(
      await screen.findByText(
        'This message has 62 recipients. The limit is 50. Remove some recipients or send it in two parts.'
      )
    ).not.toBeNull()
    expect(screen.getByRole('form', { name: 'New message' })).not.toBeNull()
    expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toEqual(false)
  })

  it('goes back to the list with Close', async () => {
    const user = userEvent.setup()

    serveApi()

    renderPage()

    await user.click(await screen.findByRole('button', { name: 'Close' }))

    await waitFor(() => {
      expect(screen.getByTestId('location').textContent).toEqual('/hello%40acme.dev')
    })
  })
})

describe('ComposeForm saving', () => {
  it('shows Saving… and then Saved', async () => {
    const user = userEvent.setup()

    serveApi({
      respond: async (call) => {
        if (call.method === 'POST') {
          await pause(40)

          return jsonResponse(outgoing())
        }

        return undefined
      }
    })

    renderForm()

    await user.type(screen.getByLabelText('Subject'), 'H')

    expect(await screen.findByText('Saving…')).not.toBeNull()
    expect(await screen.findByText('Saved')).not.toBeNull()
  })

  it('disables Send while the draft is saving', async () => {
    const user = userEvent.setup()

    serveApi({
      respond: async (call) => {
        if (call.method === 'POST') {
          await pause(60)

          return jsonResponse(outgoing())
        }

        return undefined
      }
    })

    renderForm()

    await user.type(screen.getByLabelText('Subject'), 'H')

    await waitFor(() => {
      expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toEqual(true)
    })
    await waitFor(() => {
      expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toEqual(false)
    })
  })

  it('shows why a draft could not be saved', async () => {
    const user = userEvent.setup()

    serveApi({
      respond: () => jsonResponse({ message: 'The subject is too long. Keep it under 1000 characters.' }, 422)
    })

    renderForm()

    await user.type(screen.getByLabelText('Subject'), 'H')

    expect(
      await screen.findByText('Not saved. The subject is too long. Keep it under 1000 characters.')
    ).not.toBeNull()
  })

  it('reports a draft that was sent by someone else', async () => {
    const user = userEvent.setup()

    serveApi({
      respond: (call) =>
        call.method === 'PUT'
          ? jsonResponse({ message: 'This draft was already sent.' }, 409)
          : jsonResponse(outgoing())
    })

    const { events } = renderForm()

    await user.type(screen.getByLabelText('Subject'), 'Hi')

    await waitFor(() => {
      expect(events.conflicts).toEqual(['This draft was already sent.'])
    })
  })

  it('saves what is pending when the form goes away', async () => {
    const user = userEvent.setup()
    const calls = serveApi({ respond: () => jsonResponse(outgoing()) })

    const { unmount } = renderForm({ delayInMilliseconds: 10_000 })

    await user.type(screen.getByLabelText('Subject'), 'H')
    await waitFor(() => {
      expect(writes(calls)).toEqual(['POST /api/mailboxes/hello%40acme.dev/drafts'.replace('%40', '@')])
    })

    await user.type(screen.getByLabelText('Subject'), 'ello')
    unmount()

    await waitFor(() => {
      expect(writes(calls)).toEqual([
        'POST /api/mailboxes/hello@acme.dev/drafts',
        'PUT /api/drafts/d1'
      ])
    })
    expect(calls.find((call) => call.method === 'PUT')?.body).toEqual({
      attachmentIds: [],
      cc: [],
      subject: 'Hello',
      text: '',
      to: []
    })
  })

  it('keeps an address that was typed but not confirmed when the form goes away', async () => {
    const user = userEvent.setup()
    const calls = serveApi({ respond: () => jsonResponse(outgoing()) })

    const { unmount } = renderForm({ delayInMilliseconds: 10_000 })

    await user.type(screen.getByLabelText('To'), 'sam@lee.co')
    unmount()

    await waitFor(() => {
      expect(calls.find((call) => call.method === 'POST')?.body).toEqual({
        attachmentIds: [],
        cc: [],
        subject: '',
        text: '',
        to: ['sam@lee.co']
      })
    })
  })

  it('locks From once the draft exists', async () => {
    const user = userEvent.setup()

    serveApi({ respond: () => jsonResponse(outgoing()) })

    renderForm()

    const from = screen.getByLabelText('From') as HTMLSelectElement

    expect(from.disabled).toEqual(false)

    await user.type(screen.getByLabelText('Subject'), 'H')

    await waitFor(() => {
      expect(from.disabled).toEqual(true)
    })
  })

  it('creates the draft in the mailbox that From shows', async () => {
    const user = userEvent.setup()
    const calls = serveApi({ respond: () => jsonResponse(outgoing()) })

    renderForm()

    await user.selectOptions(screen.getByLabelText('From'), 'billing@acme.dev')
    await user.type(screen.getByLabelText('Subject'), 'H')

    await waitFor(() => {
      expect(writes(calls)).toEqual(['POST /api/mailboxes/billing@acme.dev/drafts'])
    })
  })
})

describe('ComposeForm attachments', () => {
  const uploaded: UploadFile = (_address, file) =>
    Promise.resolve({ id: `id-${file.name}` })

  it('shows the 25 MiB message for a file that is too large and uploads nothing', async () => {
    const user = userEvent.setup()
    let uploads = 0

    serveApi()

    renderForm({
      uploadFile: () => {
        uploads += 1

        return Promise.resolve({ id: 'x' })
      }
    })

    await user.upload(
      screen.getByLabelText('Attach files'),
      bigFile('movie.mov', 31 * mebibyte)
    )

    expect(
      screen.getByText(
        'This message is 31 MiB. The limit is 25 MiB. Remove an attachment or share a link instead.'
      )
    ).not.toBeNull()
    expect(uploads).toEqual(0)
    expect(screen.queryByRole('list', { name: 'Attached files' })).toBeNull()
  })

  it('counts the files already attached towards the limit', async () => {
    const user = userEvent.setup()

    serveApi({ respond: () => jsonResponse(outgoing()) })

    renderForm({ uploadFile: uploaded })

    await user.upload(
      screen.getByLabelText('Attach files'),
      bigFile('one.bin', 15 * mebibyte)
    )
    await user.upload(
      screen.getByLabelText('Attach files'),
      bigFile('two.bin', 15 * mebibyte)
    )

    expect(
      screen.getByText(
        'This message is 30 MiB. The limit is 25 MiB. Remove an attachment or share a link instead.'
      )
    ).not.toBeNull()
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
  })

  it('uploads on selection with progress, adds the file to the draft and can remove it', async () => {
    const user = userEvent.setup()
    let finish: (value: { id: string }) => void = () => undefined
    let report: (fraction: number) => void = () => undefined
    let uploadedTo = ''

    const calls = serveApi({ respond: () => jsonResponse(outgoing()) })

    renderForm({
      uploadFile: (address, _file, onProgress) => {
        uploadedTo = address
        report = onProgress

        return new Promise((resolve) => {
          finish = resolve
        })
      }
    })

    await user.upload(
      screen.getByLabelText('Attach files'),
      new File(['hello'], 'report.pdf', { type: 'application/pdf' })
    )

    expect(uploadedTo).toEqual('hello@acme.dev')
    expect(screen.getByRole('progressbar', { name: 'Uploading report.pdf' })).not.toBeNull()
    expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toEqual(true)

    act(() => {
      report(0.5)
    })

    await waitFor(() => {
      expect(
        screen.getByRole('progressbar', { name: 'Uploading report.pdf' }).getAttribute('value')
      ).toEqual('0.5')
    })

    finish({ id: 'a1' })

    await waitFor(() => {
      expect(calls.find((call) => call.method === 'POST')?.body).toEqual({
        attachmentIds: ['a1'],
        cc: [],
        subject: '',
        text: '',
        to: []
      })
    })
    expect(screen.queryByRole('progressbar')).toBeNull()
    expect((screen.getByLabelText('From') as HTMLSelectElement).disabled).toEqual(true)

    await user.click(screen.getByRole('button', { name: 'Remove report.pdf' }))

    expect(screen.queryByText('report.pdf')).toBeNull()
  })

  it('shows why an upload failed and lets the person remove the file', async () => {
    const user = userEvent.setup()

    serveApi()

    renderForm({
      uploadFile: () =>
        Promise.reject(new Error('This message is 31 MiB. The limit is 25 MiB. Remove an attachment or share a link instead.'))
    })

    await user.upload(
      screen.getByLabelText('Attach files'),
      new File(['hello'], 'report.pdf')
    )

    const list = await screen.findByRole('list', { name: 'Attached files' })

    expect(
      within(list).getByText(
        'This message is 31 MiB. The limit is 25 MiB. Remove an attachment or share a link instead.'
      )
    ).not.toBeNull()

    await user.click(screen.getByRole('button', { name: 'Remove report.pdf' }))

    expect(screen.queryByRole('list', { name: 'Attached files' })).toBeNull()
  })

  it('uploads files that are dropped on the form', async () => {
    const uploads: string[] = []

    serveApi({ respond: () => jsonResponse(outgoing()) })

    renderForm({
      uploadFile: (_address, file) => {
        uploads.push(file.name)

        return Promise.resolve({ id: 'a1' })
      }
    })

    const zone = screen.getByText('Or drop files here. Up to 25 MiB in total.').parentElement

    if (zone === null) {
      throw new Error('The drop zone is missing.')
    }

    const file = new File(['hello'], 'dropped.txt', { type: 'text/plain' })

    const drop = Object.assign(
      new Event('drop', { bubbles: true, cancelable: true }),
      { dataTransfer: { files: [file] } }
    )

    act(() => {
      zone.dispatchEvent(drop)
    })

    await waitFor(() => {
      expect(uploads).toEqual(['dropped.txt'])
    })
  })
})
