const storageKey = 'courier-crow:theme'

// Without a stored theme the page follows the system. Runs before the first
// render, so the page never shows the other theme first.
export function applyStoredTheme() {
  try {
    const theme = window.localStorage.getItem(storageKey)

    if (theme === 'dark' || theme === 'light') {
      document.documentElement.dataset['theme'] = theme
    }
  } catch {
    // Storage can be blocked. The system's theme stays.
  }
}

export function switchTheme() {
  const { dataset } = document.documentElement
  const current =
    dataset['theme'] ??
    (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
  const next = current === 'dark' ? 'light' : 'dark'

  dataset['theme'] = next

  try {
    window.localStorage.setItem(storageKey, next)
  } catch {
    // The theme lasts until the page is closed.
  }
}
