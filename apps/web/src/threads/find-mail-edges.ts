type Edges = {
  left: number
  right: number
}

const elementNode = 1
const textNode = 3

// Where what can be seen of a mail starts and ends from left to right, or
// null when nothing can be seen or its page has a colour of its own. A white
// background does not count: the sheet under the mail is white too.
export function findMailEdges(content: Document): Edges | null {
  const view = content.defaultView

  if (view === null || content.body === null) {
    return null
  }

  const edges: Edges = { left: Infinity, right: -Infinity }
  const range = content.createRange()

  function add({ left, right }: DOMRect) {
    if (right > left) {
      edges.left = Math.min(edges.left, left)
      edges.right = Math.max(edges.right, right)
    }
  }

  function visit(element: Element) {
    const style = view?.getComputedStyle(element)
    const box = element.getBoundingClientRect()
    const isTiny = box.height <= 2 || box.width <= 2

    // The hidden preview line many mails start with, in its usual forms.
    if (
      style === undefined ||
      style.display === 'none' ||
      style.opacity === '0' ||
      style.visibility === 'hidden' ||
      (isTiny && style.overflow !== 'visible')
    ) {
      return
    }

    // An image this small is there to track the reader or to make space.
    if (element.localName === 'img' ? !isTiny : hasOwnLook(element, style)) {
      add(box)
    }

    for (const child of element.childNodes) {
      if (child.nodeType === elementNode) {
        visit(child as Element)
      } else if (child.nodeType === textNode && child.textContent?.trim() !== '') {
        range.selectNodeContents(child)
        add(range.getBoundingClientRect())
      }
    }
  }

  // The background of the page itself covers all of it.
  if (
    hasBackground(view.getComputedStyle(content.documentElement)) ||
    hasBackground(view.getComputedStyle(content.body))
  ) {
    return null
  }

  visit(content.body)

  return edges.right > edges.left ? edges : null
}

function hasBackground(style: CSSStyleDeclaration): boolean {
  return (
    style.backgroundImage !== 'none' ||
    !/^(?:transparent|rgb\(255, 255, 255\)|rgba\(.*, 0\))$/.test(style.backgroundColor)
  )
}

// A list counts as a whole, because its bullets are outside its text.
function hasOwnLook(element: Element, style: CSSStyleDeclaration): boolean {
  return (
    ['ol', 'ul'].includes(element.localName) ||
    hasBackground(style) ||
    [
      style.borderBottomWidth,
      style.borderLeftWidth,
      style.borderRightWidth,
      style.borderTopWidth
    ].some((width) => parseFloat(width) > 0)
  )
}
