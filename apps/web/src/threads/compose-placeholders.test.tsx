import { afterEach, describe, expect, it } from 'bun:test'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { resetReloadState } from '../api/client'
import { jsonResponse, renderWithProviders } from '../test-utils'
import { ComposeForm } from './compose-form'
import { type Call, outgoing, pause, serveApi, writes } from './test-fixtures'
import { forgetUnsaved } from './unsaved-drafts'

const originalFetch = globalThis.fetch

afterEach(async () => {
  cleanup()
  await pause(30)
  Reflect.set(globalThis, 'fetch', originalFetch)
  resetReloadState()
  forgetUnsaved('test')
  window.sessionStorage.clear()
})

function answerDrafts(call: Call) {
  if (call.method === 'GET' || !call.path.includes('/drafts')) {
    return undefined
  }

  return jsonResponse(outgoing({ state: call.path.endsWith('/send') ? 'sent' : 'draft' }))
}

function renderForm() {
  const sent: string[] = []

  renderWithProviders(
    <ComposeForm
      delayInMilliseconds={20}
      from="hello@acme.dev"
      initialValues={{ cc: [], subject: 'Hello', text: '', to: ['ada@outside.com'] }}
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

describe('Placeholders in compose', () => {
  it('highlights a placeholder that is left and asks before sending', async () => {
    const calls = serveApi({ respond: answerDrafts })
    const { sent } = renderForm()
    const user = userEvent.setup()

    await user.type(message(), 'Hi {{{{firstName}},')

    expect(screen.getByText('Fill in the highlighted parts before sending.')).toBeTruthy()
    expect(
      [...document.querySelectorAll('mark[data-placeholder]')].map((mark) => mark.textContent)
    ).toEqual(['{{firstName}}'])

    await waitFor(() => {
      expect(screen.getByText('Saved')).toBeTruthy()
    })
    await user.click(screen.getByRole('button', { name: 'Send' }))

    const dialog = await screen.findByRole('dialog', { name: 'Send with a placeholder?' })

    expect(
      within(dialog).getByText('This message still contains {{firstName}}. Send it anyway?')
    ).toBeTruthy()
    expect(writes(calls)).not.toContain('POST /api/drafts/d1/send')

    await user.click(within(dialog).getByRole('button', { name: 'Send anyway' }))

    await waitFor(() => {
      expect(sent).toEqual(['d1'])
    })
  })

  it('asks before Ctrl or Cmd and Enter send a message with a placeholder left', async () => {
    const calls = serveApi({ respond: answerDrafts })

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
})
