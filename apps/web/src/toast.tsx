import { useEffect, useSyncExternalStore } from 'react'

type Toast = {
  text: string
  undo?: () => void
}

const durationInMilliseconds = 5000

// One message at a time: a new one takes the place of the old one.
let current: Toast | null = null
const listeners = new Set<() => void>()

export function hideToast() {
  current = null

  for (const listener of listeners) {
    listener()
  }
}

export function showToast(toast: Toast) {
  current = toast

  for (const listener of listeners) {
    listener()
  }
}

// What went wrong with something the reader has moved on from.
export function showErrorToast(error: unknown) {
  showToast({
    text: error instanceof Error ? error.message : 'Something went wrong. Try again.'
  })
}

export function Toaster() {
  const toast = useSyncExternalStore(subscribe, () => current)

  useEffect(() => {
    if (toast === null) {
      return
    }

    const timer = setTimeout(hideToast, durationInMilliseconds)

    return () => {
      clearTimeout(timer)
    }
  }, [toast])

  return (
    <div
      className="pointer-events-none fixed inset-x-4 bottom-5 z-40 flex justify-center"
      role="status"
    >
      {toast === null ? null : (
        <div className="pointer-events-auto flex min-h-10 items-center gap-4 rounded-lg bg-raised px-3.5 text-foreground shadow-popover">
          <span className="py-2">{toast.text}</span>

          {toast.undo === undefined ? null : (
            <button
              className="min-h-10 rounded-md font-medium text-accent-text outline-none focus-visible:ring-2 focus-visible:ring-accent"
              onClick={() => {
                hideToast()
                toast.undo?.()
              }}
              type="button"
            >
              Undo
            </button>
          )}
        </div>
      )}
    </div>
  )
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)

  return () => {
    listeners.delete(listener)
  }
}
