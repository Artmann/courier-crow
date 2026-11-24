import { afterEach, describe, expect, it } from 'bun:test'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

import { PlaceholderTextarea } from './placeholder-textarea'

afterEach(() => {
  cleanup()
})

describe('PlaceholderTextarea', () => {
  it('marks the placeholders and scrolls the marks with the text', () => {
    const { container } = render(
      <PlaceholderTextarea
        aria-label="Message"
        onChange={() => undefined}
        text="Hi {{firstName}}, about {{company}}"
        value="Hi {{firstName}}, about {{company}}"
      />
    )
    const textarea = screen.getByRole('textbox', { name: 'Message' })
    const backdrop = container.querySelector('[aria-hidden="true"]')

    if (!(backdrop instanceof HTMLElement)) {
      throw new Error('The backdrop is rendered.')
    }

    textarea.scrollTop = 25
    fireEvent.scroll(textarea)

    expect({
      marks: [...backdrop.querySelectorAll('mark')].map((mark) => mark.textContent),
      scrollTop: backdrop.scrollTop
    }).toEqual({ marks: ['{{firstName}}', '{{company}}'], scrollTop: 25 })
  })
})
