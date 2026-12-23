import { useEffect, useRef } from 'react'

const layers = 'dialog[open], [aria-modal="true"], [role="menu"]'

// Single keys that do something anywhere on the page: not while the reader
// types, and not while a dialog or a menu is open. "mod+k" is Command or
// Control and K, and works while typing too.
export function useShortcuts(shortcuts: Record<string, () => void>) {
  const latest = useRef(shortcuts)

  latest.current = shortcuts

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || document.querySelector(layers) !== null) {
        return
      }

      const isTyping =
        event.target instanceof HTMLElement &&
        event.target.closest('input, select, textarea, [contenteditable="true"]') !== null

      if (event.key === 'Escape' && isTyping && document.activeElement instanceof HTMLElement) {
        document.activeElement.blur()

        return
      }

      const isModified = event.metaKey || event.ctrlKey

      if (event.altKey || (isTyping && !isModified)) {
        return
      }

      const shortcut = latest.current[`${isModified ? 'mod+' : ''}${event.key.toLowerCase()}`]

      if (shortcut !== undefined) {
        event.preventDefault()
        shortcut()
      }
    }

    window.addEventListener('keydown', handleKeyDown)

    return () => {
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [])
}
