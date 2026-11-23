import type { Effect } from 'effect'

import { receiveMail } from './receive-mail'

export const maxMailBytes = 25 * 1024 * 1024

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

export type MailServices = Effect.Services<ReturnType<typeof receiveMail>>

// Anything that can run the receiving code with its services. The Worker
// passes a ManagedRuntime that is built once per isolate.
export interface MailRuntime {
  runPromise: <Value, Failure>(
    effect: Effect.Effect<Value, Failure, MailServices>
  ) => Promise<Value>
}

// Reads the whole stream, or returns null as soon as it holds more than the
// limit. Always releases the reader.
async function readLimited(
  stream: ReadableStream<Uint8Array>,
  limit: number
): Promise<Uint8Array | null> {
  const reader = stream.getReader()
  const signal = AbortSignal.timeout(readTimeoutMilliseconds)
  const chunks: Uint8Array[] = []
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

      total += value.byteLength

      if (total > limit) {
        await reader.cancel()

        return null
      }

      chunks.push(value)
    }

    if (signal.aborted) {
      throw new Error('Reading the message took longer than 30 seconds.')
    }
  } finally {
    signal.removeEventListener('abort', stop)
    reader.releaseLock()
  }

  const bytes = new Uint8Array(total)
  let offset = 0

  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }

  return bytes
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
  if (message.rawSize > maxMailBytes) {
    message.setReject(tooLarge)

    return
  }

  try {
    const raw = await readLimited(message.raw, maxMailBytes)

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

    if (outcome._tag === 'Rejected') {
      message.setReject(outcome.reason)
    }
  } catch (error) {
    console.error('Could not store an incoming message', error)

    // Provisional: whether a throw makes the sending server retry is not
    // confirmed until it is tested on a real domain.
    throw error
  }
}
