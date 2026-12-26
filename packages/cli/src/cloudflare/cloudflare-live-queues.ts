import { Effect, Option, Schema } from 'effect'

import { resourceName } from '../product'
import { workerName } from './cloudflare-client'
import type { CloudflareShape } from './cloudflare-client'
import { segment } from './cloudflare-live-api'
import type { LiveApi } from './cloudflare-live-api'

// The queue that Cloudflare writes delivery problems to, the Worker that
// reads it, and one event subscription per sending domain.

const queueItem = Schema.Struct({
  consumers: Schema.optional(
    Schema.Array(Schema.Struct({ script: Schema.optional(Schema.String) }))
  ),
  queue_id: Schema.String,
  queue_name: Schema.String
})

// Other sources, such as R2, have no domain.
const subscriptionItem = Schema.Struct({
  destination: Schema.Struct({ queue_id: Schema.optional(Schema.String) }),
  id: Schema.String,
  source: Schema.Struct({ domain: Schema.optional(Schema.String), type: Schema.String })
})

const sendingSource = 'email.sending'

function readerOf(queue: typeof queueItem.Type): 'none' | 'other' | 'ours' {
  const consumers = queue.consumers ?? []

  if (consumers.length === 0) {
    return 'none'
  }

  return consumers.some((consumer) => consumer.script === workerName) ? 'ours' : 'other'
}

export function queueMethods(
  api: LiveApi
): Pick<
  CloudflareShape,
  | 'connectDeliveryQueue'
  | 'createQueue'
  | 'deleteDeliverySubscription'
  | 'deliverySubscriptions'
  | 'findQueue'
  | 'subscribeDelivery'
> {
  const subscriptionsPath = `${api.account}/event_subscriptions/subscriptions`

  return {
    // POST /accounts/:account/queues/:queue/consumers. An event that cannot
    // be stored is tried 10 times, 5 minutes apart.
    connectDeliveryQueue: (queue) =>
      api
        .write(
          'POST',
          `${api.account}/queues/${segment(queue)}/consumers`,
          {
            script_name: workerName,
            settings: { batch_size: 10, max_retries: 10, max_wait_time_ms: 5000, retry_delay: 300 },
            type: 'worker'
          },
          Schema.Unknown
        )
        .pipe(Effect.asVoid),

    // POST /accounts/:account/queues
    createQueue: (name) =>
      api
        .write(
          'POST',
          `${api.account}/queues`,
          { queue_name: name },
          Schema.Struct({ queue_id: Schema.String })
        )
        .pipe(Effect.map((created) => created.queue_id)),

    // DELETE /accounts/:account/event_subscriptions/subscriptions/:subscription
    deleteDeliverySubscription: (subscription) =>
      api.remove(`${subscriptionsPath}/${segment(subscription)}`),

    // GET /accounts/:account/event_subscriptions/subscriptions, all pages
    deliverySubscriptions: (queue) =>
      api
        .getAll(subscriptionsPath, subscriptionItem, 'event subscriptions')
        .pipe(
          Effect.map((subscriptions) =>
            subscriptions.flatMap(({ destination, id, source }) =>
              source.type === sendingSource &&
              source.domain !== undefined &&
              destination.queue_id === queue
                ? [{ domain: source.domain, id }]
                : []
            )
          )
        ),

    // GET /accounts/:account/queues?name=<name>, all pages, exact name
    findQueue: (name) =>
      api
        .getAll(`${api.account}/queues`, queueItem, 'queues', { name })
        .pipe(
          Effect.map((queues) =>
            Option.map(
              Option.fromNullishOr(queues.find((queue) => queue.queue_name === name)),
              (queue) => ({ id: queue.queue_id, reader: readerOf(queue) })
            )
          )
        ),

    // POST /accounts/:account/event_subscriptions/subscriptions
    subscribeDelivery: (zone, queue) =>
      api
        .write(
          'POST',
          subscriptionsPath,
          {
            destination: { queue_id: queue, type: 'queues.queue' },
            enabled: true,
            events: ['message.bounced', 'message.complained', 'message.failed', 'message.rejected'],
            name: `${resourceName} ${zone.domain}`,
            source: { domain: zone.domain, type: sendingSource, zone_id: zone.id }
          },
          Schema.Unknown
        )
        .pipe(Effect.asVoid)
  }
}
