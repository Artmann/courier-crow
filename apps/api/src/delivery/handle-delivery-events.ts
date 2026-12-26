import { Effect } from 'effect'

import { DeliveryProblemQueries } from '../database/delivery-problem-queries'
import { readDeliveryEvent } from './read-event'

// The parts of Cloudflare's MessageBatch that are used.
export interface DeliveryBatch {
  messages: readonly { ack: () => void; body: unknown; retry: () => void }[]
}

// Anything that can store a problem. The Worker passes its mail runtime.
export interface DeliveryRuntime {
  runPromise: <Value, Failure>(
    effect: Effect.Effect<Value, Failure, DeliveryProblemQueries>
  ) => Promise<Value>
}

// Every message is answered on its own, so one that fails does not bring the
// others back. The logs never name an address or a subject.
export async function handleDeliveryEvents(
  batch: DeliveryBatch,
  runtime: DeliveryRuntime
): Promise<void> {
  for (const message of batch.messages) {
    const event = readDeliveryEvent(message.body)

    if (event._tag === 'Unreadable') {
      console.error('A delivery event could not be read and was skipped.', { type: event.type })
    }

    if (event._tag !== 'Problem') {
      message.ack()

      continue
    }

    try {
      await runtime.runPromise(
        DeliveryProblemQueries.use((queries) => queries.record(event.problem))
      )

      message.ack()
    } catch (error) {
      console.error('A delivery event could not be stored. It will be tried again.', error)
      message.retry()
    }
  }
}
