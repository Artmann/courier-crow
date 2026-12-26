import { type RefObject, useLayoutEffect, useRef } from 'react'

// Room for the line above the newest message, which shows there is more.
const spaceAbove = 56

const readerEvents = ['keydown', 'pointerdown', 'touchstart', 'wheel']

// Scrolls a thread to its newest message when it opens. A mail with HTML gets
// its height only after a while, so the place is kept until the reader does
// something. When the message is in the upper part anyway, the thread stays at
// its top, with the subject in view.
export function useNewestInView(
  scroller: RefObject<HTMLElement | null>,
  isLoaded: boolean,
  isFresh: boolean
) {
  const hasReader = useRef(false)

  useLayoutEffect(() => {
    const element = scroller.current
    // The newest one now. Mail that comes in while the thread is open does
    // not move the page.
    const newest = [...(element?.querySelectorAll('[data-message]') ?? [])].at(-1)
    // It grows with the messages. What scrolls keeps the height of the screen.
    const messages = newest?.parentElement

    if (!isLoaded || hasReader.current || !messages) {
      return
    }

    function place() {
      if (element && newest) {
        const top =
          newest.getBoundingClientRect().top -
          element.getBoundingClientRect().top +
          element.scrollTop

        element.scrollTop = top > element.clientHeight * 0.4 ? top - spaceAbove : 0
      }
    }

    const observer = new ResizeObserver(place)

    function stop() {
      hasReader.current = true
      observer.disconnect()
    }

    place()
    observer.observe(messages)

    for (const name of readerEvents) {
      window.addEventListener(name, stop, { once: true, passive: true })
    }

    return () => {
      observer.disconnect()

      for (const name of readerEvents) {
        window.removeEventListener(name, stop)
      }
    }
    // Once for the copy of an earlier visit, and once for the answer of the API.
  }, [isFresh, isLoaded, scroller])
}
