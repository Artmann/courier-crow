import { afterEach, describe, expect, it, mock } from 'bun:test'

import { ApiError, resetReloadState } from './client'
import { uploadAttachment } from './actions'

const originalRequest = globalThis.XMLHttpRequest
const originalReload = window.location.reload

afterEach(() => {
  resetReloadState()
  window.sessionStorage.clear()
  Reflect.set(globalThis, 'XMLHttpRequest', originalRequest)
  Reflect.set(window.location, 'reload', originalReload)
})

class FakeRequest {
  static last: FakeRequest | undefined

  aborted = false
  body: unknown = null
  headers: Record<string, string> = {}
  method = ''
  onabort: (() => void) | null = null
  onerror: (() => void) | null = null
  onload: (() => void) | null = null
  ontimeout: (() => void) | null = null
  responseText = ''
  status = 0
  timeout = 0
  upload: { onprogress: ((event: unknown) => void) | null } = { onprogress: null }
  url = ''

  constructor() {
    FakeRequest.last = this
  }

  abort() {
    this.aborted = true
    this.onabort?.()
  }

  open(method: string, url: string) {
    this.method = method
    this.url = url
  }

  contentType = 'application/json'
  responseURL = ''

  fail() {
    this.onerror?.()
  }

  getResponseHeader(name: string): string | null {
    return name.toLowerCase() === 'content-type' ? this.contentType : null
  }

  reply(status: number, body: unknown) {
    this.status = status
    this.responseText = typeof body === 'string' ? body : JSON.stringify(body)
    this.onload?.()
  }

  send(body: unknown) {
    this.body = body
  }

  setRequestHeader(name: string, value: string) {
    this.headers[name] = value
  }
}

function install() {
  Reflect.set(globalThis, 'XMLHttpRequest', FakeRequest)
}

function request(): FakeRequest {
  if (FakeRequest.last === undefined) {
    throw new Error('No request was made.')
  }

  return FakeRequest.last
}

describe('uploadAttachment', () => {
  it('sends the bytes with the file name and type and reads the id', async () => {
    install()

    const file = new File(['hello'], 'my report.pdf', { type: 'application/pdf' })
    const progress: number[] = []
    const promise = uploadAttachment('hello@acme.dev', file, (fraction) => {
      progress.push(fraction)
    }, new AbortController().signal)

    const sent = request()

    sent.upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 2 })
    sent.reply(200, { id: 'a1' })

    await expect(promise).resolves.toEqual({ id: 'a1' })
    expect(sent.method).toEqual('POST')
    expect(sent.url).toEqual(
      '/api/mailboxes/hello%40acme.dev/attachments?filename=my+report.pdf'
    )
    expect(sent.headers['content-type']).toEqual('application/pdf')
    expect(sent.body).toBe(file)
    expect(sent.timeout).toEqual(300_000)
    expect(progress).toEqual([0.5])
  })

  it('rejects with the message of the API', async () => {
    install()

    const promise = uploadAttachment(
      'hello@acme.dev',
      new File(['x'], 'big.bin'),
      () => undefined,
      new AbortController().signal
    )
    const message =
      'This message is 31 MiB. The limit is 25 MiB. Remove an attachment or share a link instead.'

    request().reply(413, { message })

    const error = await promise.catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({ message, status: 413 })
  })

  it('aborts the request when the signal aborts', async () => {
    install()

    const controller = new AbortController()
    const promise = uploadAttachment(
      'hello@acme.dev',
      new File(['x'], 'a.bin'),
      () => undefined,
      controller.signal
    )

    controller.abort()

    expect(request().aborted).toEqual(true)
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('does not start when the signal is aborted already', async () => {
    install()

    FakeRequest.last = undefined

    const controller = new AbortController()

    controller.abort()

    await expect(
      uploadAttachment(
        'hello@acme.dev',
        new File(['x'], 'a.bin'),
        () => undefined,
        controller.signal
      )
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(FakeRequest.last).toBeUndefined()
  })

  it('reloads the page once for an expired session and never settles', async () => {
    install()

    const reload = mock(() => {})

    Reflect.set(window.location, 'reload', reload)

    const promise = uploadAttachment(
      'hello@acme.dev',
      new File(['x'], 'a.bin'),
      () => undefined,
      new AbortController().signal
    )
    let settled = false

    void promise.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      }
    )

    request().reply(401, '')
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(reload).toHaveBeenCalledTimes(1)
    expect(settled).toEqual(false)
  })

  async function expiredSession(prepare: (sent: FakeRequest) => void) {
    install()

    const reload = mock(() => {})

    Reflect.set(window.location, 'reload', reload)

    const promise = uploadAttachment(
      'hello@acme.dev',
      new File(['x'], 'a.bin'),
      () => undefined,
      new AbortController().signal
    )
    let settled = false

    void promise.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      }
    )

    prepare(request())
    await new Promise((resolve) => setTimeout(resolve, 20))

    return { reload, settled }
  }

  it('treats an upload that was redirected to another origin as an expired session', async () => {
    const result = await expiredSession((sent) => {
      sent.responseURL = 'https://team.cloudflareaccess.com/login'
      sent.fail()
    })

    expect(result.reload).toHaveBeenCalledTimes(1)
    expect(result.settled).toEqual(false)
  })

  it('treats a login page that came back as the answer as an expired session', async () => {
    const result = await expiredSession((sent) => {
      sent.responseURL = 'https://team.cloudflareaccess.com/login'
      sent.contentType = 'text/html'
      sent.reply(200, '<html>Sign in</html>')
    })

    expect(result.reload).toHaveBeenCalledTimes(1)
  })

  it('treats an answer that is not JSON as an expired session', async () => {
    const result = await expiredSession((sent) => {
      sent.contentType = 'text/html; charset=utf-8'
      sent.reply(200, '<html>Sign in</html>')
    })

    expect(result.reload).toHaveBeenCalledTimes(1)
  })

  it('still says offline when the upload fails without a redirect', async () => {
    install()

    const promise = uploadAttachment(
      'hello@acme.dev',
      new File(['x'], 'a.bin'),
      () => undefined,
      new AbortController().signal
    )

    request().fail()

    await expect(promise).rejects.toMatchObject({
      message: 'You seem to be offline. Check your connection and try again.',
      status: 0
    })
  })

  it('shows the session error instead of reloading again right after a reload', async () => {
    install()

    const reload = mock(() => {})

    Reflect.set(window.location, 'reload', reload)
    window.sessionStorage.setItem('mailbox:last-reload', String(Date.now()))

    const promise = uploadAttachment(
      'hello@acme.dev',
      new File(['x'], 'a.bin'),
      () => undefined,
      new AbortController().signal
    )

    request().reply(401, '')

    await expect(promise).rejects.toMatchObject({ status: 401 })
    expect(reload).not.toHaveBeenCalled()
  })
})
