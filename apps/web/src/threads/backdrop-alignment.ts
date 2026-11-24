// Keeps the highlight backdrop of a textarea in line with its text. The
// backdrop has the textarea's font, padding and wrapping, but a textarea that
// shows a scrollbar has less room for its text, so the lines would wrap at
// another place. The backdrop gets that much more padding on the right, and
// the textarea's scroll position.
export function alignBackdrop(textarea: HTMLTextAreaElement, backdrop: HTMLElement) {
  const style = getComputedStyle(textarea)
  const borders = pixels(style.borderLeftWidth) + pixels(style.borderRightWidth)
  const scrollbar = Math.max(0, textarea.offsetWidth - textarea.clientWidth - borders)

  backdrop.style.paddingRight = `${pixels(style.paddingRight) + scrollbar}px`
  backdrop.scrollTop = textarea.scrollTop
  backdrop.scrollLeft = textarea.scrollLeft
}

function pixels(value: string): number {
  const number = Number.parseFloat(value)

  return Number.isNaN(number) ? 0 : number
}
