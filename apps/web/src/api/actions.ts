import { apiFetch, ApiError } from './client'
import type {
  DraftBody,
  OutgoingMessage,
  ThreadFlags
} from './types'

const uploadTimeoutInMilliseconds = 120_000

export function createDraft(
  address: string,
  body: DraftBody
): Promise<OutgoingMessage> {
  return apiFetch<OutgoingMessage>(
    `/api/mailboxes/${encodeURIComponent(address)}/drafts`,
    jsonRequest('POST', body)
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

export type UploadFile = (
  address: string,
  file: File,
  onProgress: (fraction: number) => void
) => Promise<{ id: string }>

// Uploads the bytes of a file. Fetch cannot report upload progress, so this
// uses XMLHttpRequest.
export const uploadAttachment: UploadFile = (address, file, onProgress) => {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest()
    const query = new URLSearchParams({ filename: file.name })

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

    request.onerror = () => {
      reject(
        new ApiError(
          'You seem to be offline. Check your connection and try again.',
          0
        )
      )
    }

    request.ontimeout = () => {
      reject(new ApiError('The upload took too long. Try again.', 0))
    }

    request.onload = () => {
      // An expired Access session answers with the login page. Reloading
      // sends the whole page through the sign-in.
      if (request.status === 401) {
        window.location.reload()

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
