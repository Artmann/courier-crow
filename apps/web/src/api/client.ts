const offlineMessage =
  'You seem to be offline. Check your connection and try again.'
const timeoutMessage = 'The server took too long to answer. Try again.'
const genericMessage = 'Something went wrong. Try again.'
const sessionMessage =
  'Your session could not be refreshed. Reload the page or sign in again.'
const timeoutInMilliseconds = 30_000
const reloadGuardInMilliseconds = 30_000
const reloadKey = 'mailbox:last-reload'

export class ApiError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)

    this.name = 'ApiError'
    this.status = status
  }
}

export async function apiFetch<T>(
  path: string,
  init: RequestInit = {}
): Promise<T> {
  const { response, timeout } = await send(path, init)

  if (response.status === 204) {
    return undefined as T
  }

  try {
    return (await response.json()) as T
  } catch {
    throw new ApiError(timeout.aborted ? timeoutMessage : genericMessage, 0)
  }
}

// A file the API gives, such as an export, read whole, with the file name
// its Content-Disposition gives (null when it gives none). Fails the way
// apiFetch does, with the API's message.
export async function apiFetchFile(
  path: string
): Promise<{ blob: Blob; filename: string | null }> {
  const { response, timeout } = await send(path, {})

  try {
    const filename = /filename="([^"]+)"/.exec(
      response.headers.get('content-disposition') ?? ''
    )

    return { blob: await response.blob(), filename: filename?.[1] ?? null }
  } catch {
    throw new ApiError(timeout.aborted ? timeoutMessage : genericMessage, 0)
  }
}

// Sends a request and gives the response when it is a success. An expired
// session reloads the page; anything else fails with an ApiError.
async function send(
  path: string,
  init: RequestInit
): Promise<{ response: Response; timeout: AbortSignal }> {
  const timeout = AbortSignal.timeout(timeoutInMilliseconds)
  const signal =
    init.signal === undefined || init.signal === null
      ? timeout
      : AbortSignal.any([init.signal, timeout])

  let response: Response

  try {
    response = await fetch(path, {
      ...init,
      credentials: 'same-origin',
      redirect: 'manual',
      signal
    })
  } catch (error) {
    if (init.signal?.aborted) {
      throw error
    }

    if (timeout.aborted) {
      throw new ApiError(timeoutMessage, 0)
    }

    throw new ApiError(offlineMessage, 0)
  }

  // An expired Access session answers with a redirect to the login page.
  // Reloading sends the whole page through the sign-in. The promise never
  // settles so no error flashes while the page reloads.
  if (response.type === 'opaqueredirect' || response.status === 401) {
    return reloadForSession()
  }

  if (!response.ok) {
    throw new ApiError(await readErrorMessage(response), response.status)
  }

  return { response, timeout }
}

const reloadWaitInMilliseconds = 10_000

// True from the moment a reload is asked for until the page is gone, so a
// second request that fails with 401 meanwhile waits for the reload as well.
// If the page is still here after ten seconds the reload did not happen (a
// prompt was answered with Stay, say): the flag is cleared and everything that
// waited gets the session error.
let isReloading = false
let reloadTimer: ReturnType<typeof setTimeout> | null = null

// One entry for each request that waits, so no more than the requests under
// way, and all of them go when the timer ends.
const waiters = new Set<(error: ApiError) => void>()
const beforeReload = new Set<() => void>()

function expireReload() {
  isReloading = false
  reloadTimer = null

  const error = new ApiError(sessionMessage, 401)

  for (const reject of waiters) {
    reject(error)
  }

  waiters.clear()
}

export function isSessionReloading(): boolean {
  return isReloading
}

// Runs before the page is reloaded for an expired session. The compose form
// keeps its unsaved text here, and the prompt that asks to stay on the page
// does not apply to this reload.
export function onBeforeSessionReload(listener: () => void): () => void {
  beforeReload.add(listener)

  return () => {
    beforeReload.delete(listener)
  }
}

// A reload starts a fresh page, which starts with the flag false. Tests call
// this to get that state back.
export function resetReloadState() {
  isReloading = false
  waiters.clear()

  if (reloadTimer !== null) {
    clearTimeout(reloadTimer)
    reloadTimer = null
  }
}

// The page is reloaded to send the reader through the sign-in again. The
// promise does not settle while the page reloads, so no error flashes. A
// session that cannot be refreshed would reload the page forever, so this
// reloads at most once every 30 seconds and shows an error the reader can read
// after that.
export function reloadForSession<T>(): Promise<T> {
  if (!isReloading) {
    if (reloadedRecently()) {
      return Promise.reject(new ApiError(sessionMessage, 401))
    }

    isReloading = true

    for (const listener of beforeReload) {
      try {
        listener()
      } catch {
        // A listener that fails must not keep the page from reloading.
      }
    }

    reloadTimer = setTimeout(expireReload, reloadWaitInMilliseconds)
    window.location.reload()
  }

  return new Promise<T>((_resolve, reject) => {
    waiters.add(reject)
  })
}

// Storage that cannot be read or written counts as a recent reload: without it
// there is no guard against a loop.
function reloadedRecently(): boolean {
  const now = Date.now()

  try {
    const last = Number(window.sessionStorage.getItem(reloadKey) ?? 0)

    if (now - last < reloadGuardInMilliseconds) {
      return true
    }

    window.sessionStorage.setItem(reloadKey, String(now))
  } catch {
    return true
  }

  return false
}

async function readErrorMessage(response: Response): Promise<string> {
  try {
    const body: unknown = await response.json()

    if (
      typeof body === 'object' &&
      body !== null &&
      'message' in body &&
      typeof body.message === 'string'
    ) {
      return body.message
    }
  } catch {
    return genericMessage
  }

  return genericMessage
}
