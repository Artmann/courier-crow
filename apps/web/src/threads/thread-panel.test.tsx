import { afterEach, describe, expect, it } from 'bun:test'
import { cleanup, render, screen, within } from '@testing-library/react'

import { message, thread } from './test-fixtures'
import { ThreadPanel } from './thread-panel'

afterEach(cleanup)

const file = (id: string, filename: string) => ({
  contentType: 'application/pdf',
  filename,
  id,
  sizeInBytes: 2048
})

describe('ThreadPanel', () => {
  it('is about the newest mail that came in, with every attachment', () => {
    render(
      <ThreadPanel
        thread={thread({
          messages: [
            message({ attachments: [file('a1', 'first.pdf')], id: 'm1' }),
            message({
              authentication: { dkim: 'pass', dmarc: null, spf: 'fail' },
              cc: ['kim@lee.co'],
              from: { address: 'kim@lee.co', name: 'Kim Lee' },
              id: 'm2'
            }),
            message({
              attachments: [file('a2', 'quote.pdf')],
              from: { address: 'hello@acme.dev', name: null },
              id: 'm3',
              state: 'sent'
            }),
            message({ attachments: [file('a3', 'unsent.pdf')], id: 'm4', state: 'draft' })
          ]
        })}
      />
    )

    const panel = within(screen.getByRole('complementary', { name: 'Conversation details' }))

    expect(panel.getByText('Received').nextElementSibling?.textContent).toContain('2020')
    expect(panel.getByText('Kim Lee')).not.toBeNull()
    expect(panel.getAllByRole('definition').slice(-3).map((row) => row.textContent)).toEqual([
      'Failed',
      'Passed',
      'Not checked'
    ])
    expect(panel.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual([
      '/api/attachments/a1',
      '/api/attachments/a2'
    ])
  })

  it('leaves out checks and attachments when only sent mail exists', () => {
    render(<ThreadPanel thread={thread({ messages: [message({ state: 'sent' })] })} />)

    expect(screen.getAllByRole('heading').map((heading) => heading.textContent)).toEqual([
      'Details'
    ])
    expect(screen.getByText('Sent').nextElementSibling?.textContent).toContain('2020')
  })

  it('shows nothing for a conversation that is only a draft', () => {
    const { container } = render(
      <ThreadPanel thread={thread({ messages: [message({ state: 'draft' })] })} />
    )

    expect(container.childElementCount).toEqual(0)
  })
})
