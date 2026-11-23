import { afterEach, describe, expect, it, jest, mock } from 'bun:test'

import { jsonResponse } from '../test-utils'
import {
  ApiError,
  apiFetch,
  isSessionReloading,
  onBeforeSessionReload,
  resetReloadState
} from './client'

const originalFetch = globalThis.fetch
const originalReload = window.location.reload

afterEach(() => {
  resetReloadState()
  window.sessionStorage.clear()
  Reflect.set(globalThis, 'fetch', originalFetch)
  Reflect.set(window.location, 'reload', originalReload)
})

function stubFetch(
  implementation: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
) {
  const stub = mock(implementation)

  Reflect.set(globalThis, 'fetch', stub)

  return stub
}

function stubReload() {
  const reload = mock(() => {})

  Reflect.set(window.location, 'reload', reload)

  return reload
}

async function settlesWithin(promise: Promise<unknown>): Promise<boolean> {
  const marker = Symbol('pending')
  const result = await Promise.race([
    promise.then(
      () => 'settled',
      () => 'settled'
    ),
    new Promise((resolve) => setTimeout(() => resolve(marker), 50))
  ])

  return result !== marker
}

describe('apiFetch', () => {
  it('sends same-origin credentials, manual redirects and a timeout signal', async () => {
    const stub = stubFetch(() => Promise.resolve(jsonResponse({ ok: true })))

    const result = await apiFetch<{ ok: boolean }>('/api/me')

    expect(result).toEqual({ ok: true })

    const call = stub.mock.calls[0]
    const init = call?.[1]

    expect(call?.[0]).toEqual('/api/me')
    expect(init?.credentials).toEqual('same-origin')
    expect(init?.redirect).toEqual('manual')
    expect(init?.signal).toBeInstanceOf(AbortSignal)
  })

  it('reloads the page and never settles when Access answers with a redirect', async () => {
    const reload = stubReload()

    stubFetch(() =>
      Promise.resolve({ ok: false, status: 0, type: 'opaqueredirect' } as Response)
    )

    const pending = apiFetch('/api/me')

    expect(await settlesWithin(pending)).toEqual(false)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('reloads the page and never settles on 401', async () => {
    const reload = stubReload()

    stubFetch(() =>
      Promise.resolve(jsonResponse({ message: 'Sign in to continue.' }, 401))
    )

    const pending = apiFetch('/api/me')

    expect(await settlesWithin(pending)).toEqual(false)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('reloads again once the last reload is older than 30 seconds', async () => {
    const reload = stubReload()

    window.sessionStorage.setItem(
      'mailbox:last-reload',
      String(Date.now() - 31_000)
    )

    stubFetch(() => Promise.resolve(jsonResponse({}, 401)))

    expect(await settlesWithin(apiFetch('/api/me'))).toEqual(false)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('throws instead of reloading again within 30 seconds', async () => {
    const reload = stubReload()

    stubFetch(() => Promise.resolve(jsonResponse({}, 401)))

    expect(await settlesWithin(apiFetch('/api/me'))).toEqual(false)

    // The page that was reloaded starts again, and the session is still bad.
    resetReloadState()

    const error = await apiFetch('/api/me').catch((caught: unknown) => caught)

    expect(reload).toHaveBeenCalledTimes(1)
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({
      message:
        'Your session could not be refreshed. Reload the page or sign in again.',
      status: 401
    })
  })

  it('shows the session error instead of reloading when sessionStorage is not available', async () => {
    const reload = stubReload()
    const original = Object.getOwnPropertyDescriptor(window, 'sessionStorage')

    Object.defineProperty(window, 'sessionStorage', {
      configurable: true,
      get() {
        throw new Error('Storage is blocked.')
      }
    })

    stubFetch(() => Promise.resolve(jsonResponse({}, 401)))

    try {
      const error = await apiFetch('/api/me').catch((caught: unknown) => caught)

      expect(reload).not.toHaveBeenCalled()
      expect(error).toMatchObject({ status: 401 })
    } finally {
      if (original !== undefined) {
        Object.defineProperty(window, 'sessionStorage', original)
      }
    }
  })

  it('lets a second 401 on the same page wait for the reload instead of showing an error', async () => {
    const reload = stubReload()

    stubFetch(() => Promise.resolve(jsonResponse({}, 401)))

    const first = apiFetch('/api/me')
    const second = apiFetch('/api/threads/t1')

    expect(await settlesWithin(first)).toEqual(false)
    expect(await settlesWithin(second)).toEqual(false)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('tells the listeners before it reloads, so unsaved text can be kept, and says a reload is under way', async () => {
    const reload = stubReload()
    const events: string[] = []

    const stop = onBeforeSessionReload(() => {
      events.push(`listener, reloading: ${isSessionReloading()}`)
    })

    Reflect.set(
      window.location,
      'reload',
      mock(() => {
        events.push(`reload, reloading: ${isSessionReloading()}`)
      })
    )

    stubFetch(() => Promise.resolve(jsonResponse({}, 401)))

    expect(await settlesWithin(apiFetch('/api/me'))).toEqual(false)
    expect(events).toEqual(['listener, reloading: true', 'reload, reloading: true'])
    expect(reload).not.toHaveBeenCalled()

    stop()
  })

  it('stops waiting for a reload that did not happen and shows the session error', async () => {
    stubReload()
    stubFetch(() => Promise.resolve(jsonResponse({}, 401)))

    jest.useFakeTimers()

    try {
      const first = apiFetch('/api/me').catch((caught: unknown) => caught)
      const second = apiFetch('/api/threads/t1').catch((caught: unknown) => caught)

      await Promise.resolve()
      await Promise.resolve()
      await new Promise((resolve) => queueMicrotask(() => resolve(undefined)))

      jest.advanceTimersByTime(9_000)

      expect(isSessionReloading()).toEqual(true)

      jest.advanceTimersByTime(1_500)

      expect(isSessionReloading()).toEqual(false)

      for (const error of await Promise.all([first, second])) {
        expect(error).toBeInstanceOf(ApiError)
        expect(error).toMatchObject({ status: 401 })
      }
    } finally {
      jest.useRealTimers()
    }
  })

  it('maps a 200 that is not JSON to an ApiError', async () => {
    stubFetch(() => Promise.resolve(new Response('<html>Login</html>')))

    const error = await apiFetch('/api/me').catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({
      message: 'Something went wrong. Try again.',
      status: 0
    })
  })

  it('throws an ApiError with the message of the response body', async () => {
    stubFetch(() =>
      Promise.resolve(
        jsonResponse({ message: 'You do not have access to this mailbox.' }, 403)
      )
    )

    const error = await apiFetch('/api/mailboxes/a@b.c/threads').catch(
      (caught: unknown) => caught
    )

    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({
      message: 'You do not have access to this mailbox.',
      status: 403
    })
  })

  it('uses a generic message when the body is not our JSON', async () => {
    stubFetch(() =>
      Promise.resolve(new Response('<html>Bad gateway</html>', { status: 502 }))
    )

    const error = await apiFetch('/api/me').catch((caught: unknown) => caught)

    expect(error).toMatchObject({
      message: 'Something went wrong. Try again.',
      status: 502
    })
  })

  it('uses a generic message when the JSON has no message', async () => {
    stubFetch(() => Promise.resolve(jsonResponse({ error: 'nope' }, 500)))

    const error = await apiFetch('/api/me').catch((caught: unknown) => caught)

    expect(error).toMatchObject({
      message: 'Something went wrong. Try again.',
      status: 500
    })
  })

  it('throws an offline ApiError when the request fails', async () => {
    stubFetch(() => Promise.reject(new TypeError('Failed to fetch')))

    const error = await apiFetch('/api/me').catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({
      message: 'You seem to be offline. Check your connection and try again.',
      status: 0
    })
  })

  it('throws a timeout ApiError when the request takes longer than 30 seconds', async () => {
    const timeout = new AbortController()

    timeout.abort()

    const spy = mock(() => timeout.signal)
    const original = AbortSignal.timeout

    Reflect.set(AbortSignal, 'timeout', spy)

    stubFetch(() => Promise.reject(new DOMException('Timed out', 'TimeoutError')))

    try {
      const error = await apiFetch('/api/me').catch((caught: unknown) => caught)

      expect(spy).toHaveBeenCalledWith(30_000)
      expect(error).toMatchObject({
        message: 'The server took too long to answer. Try again.',
        status: 0
      })
    } finally {
      Reflect.set(AbortSignal, 'timeout', original)
    }
  })

  it('rethrows the abort when the caller cancels the request', async () => {
    const controller = new AbortController()

    stubFetch(() => {
      controller.abort()

      return Promise.reject(new DOMException('Aborted', 'AbortError'))
    })

    const error = await apiFetch('/api/me', {
      signal: controller.signal
    }).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(DOMException)
  })
})
