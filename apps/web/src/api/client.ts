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
    if (reloadedRecently()) {
      throw new ApiError(sessionMessage, 401)
    }

    window.location.reload()

    return new Promise<T>(() => {})
  }

  if (!response.ok) {
    throw new ApiError(await readErrorMessage(response), response.status)
  }

  if (response.status === 204) {
    return undefined as T
  }

  try {
    return (await response.json()) as T
  } catch {
    throw new ApiError(timeout.aborted ? timeoutMessage : genericMessage, 0)
  }
}

// A session that cannot be refreshed would reload the page forever. Reloading
// at most once every 30 seconds turns that into an error the reader can read.
function reloadedRecently(): boolean {
  const now = Date.now()

  try {
    const last = Number(window.sessionStorage.getItem(reloadKey) ?? 0)

    if (now - last < reloadGuardInMilliseconds) {
      return true
    }

    window.sessionStorage.setItem(reloadKey, String(now))
  } catch {
    return false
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
