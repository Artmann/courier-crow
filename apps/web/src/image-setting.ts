import { useSyncExternalStore } from 'react'

const storageKey = 'courier-crow:images'

const listeners = new Set<() => void>()

let showsImages = readStored()

// Whether mail loads its images from the internet when it opens. They do
// unless the reader blocks them, in this browser.
export function useShowsImages(): boolean {
  return useSyncExternalStore(subscribe, () => showsImages)
}

export function setShowsImages(next: boolean) {
  showsImages = next

  try {
    window.localStorage.setItem(storageKey, next ? 'shown' : 'blocked')
  } catch {
    // Storage can be blocked. The choice lasts until the page is closed.
  }

  for (const listener of listeners) {
    listener()
  }
}

function readStored(): boolean {
  try {
    return window.localStorage.getItem(storageKey) !== 'blocked'
  } catch {
    return true
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener)

  return () => {
    listeners.delete(listener)
  }
}
