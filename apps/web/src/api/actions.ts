import { apiFetch, apiFetchFile, ApiError, reloadForSession } from './client'
import { saveFile } from './save-file'
import type {
  Contact,
  ContactChange,
  DraftBody,
  OutgoingMessage,
  Snippet,
  SnippetBody,
  SnippetChange,
  ThreadFlags
} from './types'

const uploadTimeoutInMilliseconds = 300_000

// Lets an address that unsubscribed get the app's series again. The API
// logs who did it.
export function allowAgain(name: string, address: string): Promise<void> {
  return apiFetch<void>(
    `/api/apps/${encodeURIComponent(name)}/suppressions/${encodeURIComponent(address)}`,
    { method: 'DELETE' }
  )
}

// Downloads the contacts a list shows (its filter and search) as a CSV file
// and saves it. A refused export fails with the API's message.
export async function exportContacts(
  address: string,
  parameters: URLSearchParams
): Promise<void> {
  const { blob, filename } = await apiFetchFile(
    `/api/mailboxes/${encodeURIComponent(address)}/contacts.csv?${parameters.toString()}`
  )

  saveFile(blob, filename ?? 'contacts.csv')
}

export function createSnippet(
  address: string,
  body: SnippetBody
): Promise<Snippet> {
  return apiFetch<Snippet>(
    `/api/mailboxes/${encodeURIComponent(address)}/snippets`,
    jsonRequest('POST', body)
  )
}

export function createDraft(
  address: string,
  body: DraftBody
): Promise<OutgoingMessage> {
  return apiFetch<OutgoingMessage>(
    `/api/mailboxes/${encodeURIComponent(address)}/drafts`,
    jsonRequest('POST', body)
  )
}

// Deletes a snippet for everyone with access to its mailbox. One that is gone
// already counts as deleted.
export function deleteSnippet(address: string, id: string): Promise<void> {
  return apiFetch<void>(
    `/api/mailboxes/${encodeURIComponent(address)}/snippets/${encodeURIComponent(id)}`,
    { method: 'DELETE' }
  )
}

// Deletes a draft for everyone with access to its mailbox.
export function discardDraft(id: string): Promise<void> {
  return apiFetch<void>(`/api/drafts/${encodeURIComponent(id)}`, {
    method: 'DELETE'
  })
}

// Gives up on a message whose send has not finished after 5 minutes. It
// becomes failed and uncertain, so sending it again asks first.
export function giveUpMessage(id: string): Promise<OutgoingMessage> {
  return apiFetch<OutgoingMessage>(
    `/api/messages/${encodeURIComponent(id)}/give-up`,
    { method: 'POST' }
  )
}

export function retryMessage(
  id: string,
  options: { confirmPossibleDuplicate?: boolean } = {}
): Promise<OutgoingMessage> {
  return apiFetch<OutgoingMessage>(
    `/api/messages/${encodeURIComponent(id)}/retry`,
    options.confirmPossibleDuplicate === true
      ? jsonRequest('POST', { confirmPossibleDuplicate: true })
      : { method: 'POST' }
  )
}

export function sendDraft(id: string): Promise<OutgoingMessage> {
  return apiFetch<OutgoingMessage>(
    `/api/drafts/${encodeURIComponent(id)}/send`,
    { method: 'POST' }
  )
}

export function setThreadFlags(id: string, flags: ThreadFlags): Promise<void> {
  return apiFetch<void>(
    `/api/threads/${encodeURIComponent(id)}/flags`,
    jsonRequest('POST', flags)
  )
}

export function updateDraft(
  id: string,
  body: DraftBody
): Promise<OutgoingMessage> {
  return apiFetch<OutgoingMessage>(
    `/api/drafts/${encodeURIComponent(id)}`,
    jsonRequest('PUT', body)
  )
}

// Saves the status, the note or both. What is left out stays.
export function updateContact(
  address: string,
  contactAddress: string,
  change: ContactChange
): Promise<Contact> {
  return apiFetch<Contact>(
    `/api/mailboxes/${encodeURIComponent(address)}/contacts/${encodeURIComponent(contactAddress)}`,
    jsonRequest('PUT', change)
  )
}

export function updateSnippet(
  address: string,
  id: string,
  body: SnippetChange
): Promise<Snippet> {
  return apiFetch<Snippet>(
    `/api/mailboxes/${encodeURIComponent(address)}/snippets/${encodeURIComponent(id)}`,
    jsonRequest('PUT', body)
  )
}

export type UploadFile = (
  address: string,
  file: File,
  onProgress: (fraction: number) => void,
  signal: AbortSignal
) => Promise<{ id: string }>

function isOtherOrigin(address: string): boolean {
  if (address === '') {
    return false
  }

  try {
    return new URL(address, window.location.href).origin !== window.location.origin
  } catch {
    return false
  }
}

function abortError(): DOMException {
  return new DOMException('The upload was cancelled.', 'AbortError')
}

// Uploads the bytes of a file. Fetch cannot report upload progress, so this
// uses XMLHttpRequest. Aborting the signal stops the upload.
export const uploadAttachment: UploadFile = (
  address,
  file,
  onProgress,
  signal
) => {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError())

      return
    }

    const request = new XMLHttpRequest()
    const query = new URLSearchParams({ filename: file.name })

    function handleAbort() {
      request.abort()
    }

    signal.addEventListener('abort', handleAbort, { once: true })

    request.onabort = () => {
      signal.removeEventListener('abort', handleAbort)
      reject(abortError())
    }

    request.open(
      'POST',
      `/api/mailboxes/${encodeURIComponent(address)}/attachments?${query}`
    )
    request.timeout = uploadTimeoutInMilliseconds
    request.setRequestHeader(
      'content-type',
      file.type === '' ? 'application/octet-stream' : file.type
    )

    request.upload.onprogress = (event) => {
      if (event.lengthComputable) {
        onProgress(event.loaded / event.total)
      }
    }

    // A network error does not tell an expired session (a redirect to the
    // Access login page on another origin) from being offline: the response
    // has no address then. /api/me tells them apart. apiFetch sends an
    // expired session through the reload itself, and gives the session error
    // when the page was reloaded a moment ago.
    request.onerror = () => {
      signal.removeEventListener('abort', handleAbort)

      const offline = new ApiError(
        'You seem to be offline. Check your connection and try again.',
        0
      )

      apiFetch<unknown>('/api/me').then(
        () => {
          reject(offline)
        },
        (error: unknown) => {
          reject(
            error instanceof ApiError && error.status !== 0 ? error : offline
          )
        }
      )
    }

    request.ontimeout = () => {
      signal.removeEventListener('abort', handleAbort)
      reject(new ApiError('The upload took too long. Try again.', 0))
    }

    request.onload = () => {
      signal.removeEventListener('abort', handleAbort)

      // An expired Access session answers with the login page. Reloading
      // sends the whole page through the sign-in, with the same guard as
      // every other request.
      // A login page that came back as the answer is the same thing: it is
      // from another origin, or it is not the JSON the API answers with.
      const isLoginPage =
        request.status === 401 ||
        isOtherOrigin(request.responseURL) ||
        (request.status >= 200 &&
          request.status < 300 &&
          !(request.getResponseHeader('content-type') ?? '').includes('json'))

      if (isLoginPage) {
        reloadForSession<{ id: string }>().then(resolve, reject)

        return
      }

      if (request.status >= 200 && request.status < 300) {
        try {
          const body: unknown = JSON.parse(request.responseText)

          if (
            typeof body === 'object' &&
            body !== null &&
            'id' in body &&
            typeof body.id === 'string'
          ) {
            resolve({ id: body.id })

            return
          }
        } catch {
          // Falls through to the generic message.
        }
      }

      reject(new ApiError(readMessage(request.responseText), request.status))
    }

    request.send(file)
  })
}

function jsonRequest(method: string, body: unknown): RequestInit {
  return {
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
    method
  }
}

function readMessage(responseText: string): string {
  try {
    const body: unknown = JSON.parse(responseText)

    if (
      typeof body === 'object' &&
      body !== null &&
      'message' in body &&
      typeof body.message === 'string'
    ) {
      return body.message
    }
  } catch {
    // Falls through to the generic message.
  }

  return 'Something went wrong. Try again.'
}
