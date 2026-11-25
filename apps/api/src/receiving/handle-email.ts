import { mebibyte } from '@couriercrow/core'
import type { Effect } from 'effect'

import { unsubscribeByToken, unsubscribeTokenOfAddress } from '../series/unsubscribe'
import { receiveMail } from './receive-mail'

// Email Routing's limit for a received message. It happens to equal the
// sending limit, but it is Cloudflare's receiving limit, not ours.
export const maxMailBytes = 25 * mebibyte

const readTimeoutMilliseconds = 30_000
const tooLarge = 'Message is larger than 25 MiB'

// The part of Cloudflare's ForwardableEmailMessage that is used here, so the
// handler can be tested without Cloudflare.
export interface IncomingEmail {
  from: string
  raw: ReadableStream<Uint8Array>
  rawSize: number
  setReject: (reason: string) => void
  to: string
}

export type MailServices =
  | Effect.Services<ReturnType<typeof receiveMail>>
  | Effect.Services<ReturnType<typeof unsubscribeByToken>>

// Anything that can run the receiving code with its services. The Worker
// passes a ManagedRuntime that is built once per isolate.
export interface MailRuntime {
  runPromise: <Value, Failure>(
    effect: Effect.Effect<Value, Failure, MailServices>
  ) => Promise<Value>
}

// Reads the whole stream into one buffer, or returns null as soon as it holds
// more than the limit. The buffer starts at the announced size and grows only
// if more arrives, so a message is never held twice. Always releases the
// reader.
async function readLimited(
  stream: ReadableStream<Uint8Array>,
  announcedSize: number,
  limit: number
): Promise<Uint8Array | null> {
  const reader = stream.getReader()
  const signal = AbortSignal.timeout(readTimeoutMilliseconds)

  let buffer = new Uint8Array(
    announcedSize > 0 && announcedSize <= limit ? announcedSize : 64 * 1024
  )
  let total = 0

  const stop = () => {
    reader.cancel().catch(() => undefined)
  }

  signal.addEventListener('abort', stop)

  try {
    while (true) {
      const { done, value } = await reader.read()

      if (done) {
        break
      }

      if (total + value.byteLength > limit) {
        // A failing cancel must not turn the reject into a throw.
        await reader.cancel().catch(() => undefined)

        return null
      }

      if (total + value.byteLength > buffer.byteLength) {
        const grown = new Uint8Array(
          Math.min(
            limit,
            Math.max(total + value.byteLength, buffer.byteLength * 2)
          )
        )

        grown.set(buffer.subarray(0, total))
        buffer = grown
      }

      buffer.set(value, total)
      total += value.byteLength
    }

    if (signal.aborted) {
      throw new Error('Reading the message took longer than 30 seconds.')
    }
  } finally {
    signal.removeEventListener('abort', stop)
    reader.releaseLock()
  }

  return buffer.subarray(0, total)
}

// Stores an incoming message, or rejects it with a reason the sending server
// sees. A failure throws, so the delivery is not acknowledged.
export async function handleEmail(
  message: IncomingEmail,
  options: {
    runtime: MailRuntime
    trustedAuthenticationHost: string | null
  }
): Promise<void> {
  try {
    // Mail to unsubscribe+<token>@<domain> unsubscribes and is not stored,
    // whatever it says. An unknown token is dropped the same way, so the
    // answer does not tell whether a token exists.
    const token = unsubscribeTokenOfAddress(message.to)

    if (token !== null) {
      await options.runtime.runPromise(unsubscribeByToken(token))

      return
    }

    if (message.rawSize > maxMailBytes) {
      message.setReject(tooLarge)

      return
    }

    const raw = await readLimited(message.raw, message.rawSize, maxMailBytes)

    if (raw === null) {
      message.setReject(tooLarge)

      return
    }

    const outcome = await options.runtime.runPromise(
      receiveMail({
        raw,
        receivedAt: new Date(),
        recipient: message.to,
        sender: message.from,
        trustedAuthenticationHost: options.trustedAuthenticationHost
      })
    )

    switch (outcome._tag) {
      case 'AlreadyStored':
      case 'Stored':
        return

      case 'Rejected':
        message.setReject(outcome.reason)

        return

      default: {
        const unknown: never = outcome

        throw new Error(`Unknown receive outcome: ${JSON.stringify(unknown)}`)
      }
    }
  } catch (error) {
    console.error('Could not store an incoming message', error)

    // Provisional: whether a throw makes the sending server retry is not
    // confirmed until it is tested on a real domain.
    throw error
  }
}
