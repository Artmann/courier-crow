import { describe, expect, it } from 'bun:test'

import { alignBackdrop } from './backdrop-alignment'

// happy-dom does no layout, so the sizes a browser would measure are set by
// hand: a textarea 300 wide with 1px borders and a 15px scrollbar.
function textareaWith(sizes: { clientWidth: number; offsetWidth: number }) {
  const textarea = document.createElement('textarea')

  textarea.style.borderLeftWidth = '1px'
  textarea.style.borderRightWidth = '1px'
  textarea.style.paddingRight = '12px'
  Object.defineProperty(textarea, 'clientWidth', { value: sizes.clientWidth })
  Object.defineProperty(textarea, 'offsetWidth', { value: sizes.offsetWidth })
  document.body.append(textarea)

  return textarea
}

describe('alignBackdrop', () => {
  it('makes room for the scrollbar of the textarea and takes its scroll position', () => {
    const textarea = textareaWith({ clientWidth: 283, offsetWidth: 300 })
    const backdrop = document.createElement('div')

    textarea.scrollTop = 40
    textarea.scrollLeft = 3
    alignBackdrop(textarea, backdrop)

    expect({
      paddingRight: backdrop.style.paddingRight,
      scrollLeft: backdrop.scrollLeft,
      scrollTop: backdrop.scrollTop
    }).toEqual({ paddingRight: '27px', scrollLeft: 3, scrollTop: 40 })
  })

  it('keeps the padding of the textarea when it has no scrollbar', () => {
    const textarea = textareaWith({ clientWidth: 298, offsetWidth: 300 })
    const backdrop = document.createElement('div')

    alignBackdrop(textarea, backdrop)

    expect(backdrop.style.paddingRight).toEqual('12px')
  })
})
