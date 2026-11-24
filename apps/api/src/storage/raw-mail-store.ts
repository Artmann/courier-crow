import type { R2Bucket } from '@cloudflare/workers-types'
import { Clock, Context, Effect, Layer, Option, Schema } from 'effect'

export class StorageError extends Schema.TaggedError<StorageError>()(
  'StorageError',
  { message: Schema.String }
) {}

interface RawMailStoreShape {
  delete: (keys: readonly string[]) => Effect.Effect<void, StorageError>
  // Deletes at most `limit` objects whose key starts with the prefix, and
  // says whether none is left. Callers end the prefix with "/" so one
  // mailbox never matches another, and call again until it is done.
  deleteByPrefix: (
    prefix: string,
    limit: number
  ) => Effect.Effect<{ isDone: boolean }, StorageError>
  get: (
    key: string
  ) => Effect.Effect<Option.Option<ReadableStream>, StorageError>
  // At most `limit` keys under the prefix, in key order, after startAfter,
  // with when each was written. isTruncated: there are more.
  list: (
    prefix: string,
    startAfter: string | null,
    limit: number
  ) => Effect.Effect<
    { isTruncated: boolean; objects: readonly { key: string; uploadedAt: number }[] },
    StorageError
  >
  // Bytes only: R2 refuses a stream when it does not know the length.
  put: (key: string, body: Uint8Array) => Effect.Effect<void, StorageError>
}

export class RawMailStore extends Context.Service<
  RawMailStore,
  RawMailStoreShape
>()('RawMailStore') {}

// One object store per layer build, for tests.
export const RawMailStoreMemory: Layer.Layer<RawMailStore> = Layer.sync(
  RawMailStore,
  () => {
    const objects = new Map<string, Uint8Array>()
    // When each object was written, by the clock of the effect that wrote
    // it, so a test clock moves it.
    const uploaded = new Map<string, number>()

    return RawMailStore.of({
      delete: (keys) =>
        Effect.sync(() => {
          for (const key of keys) {
            objects.delete(key)
          }
        }),

      deleteByPrefix: (prefix, limit) =>
        Effect.sync(() => {
          const matching = [...objects.keys()].filter((key) =>
            key.startsWith(prefix)
          )

          for (const key of matching.slice(0, limit)) {
            objects.delete(key)
          }

          return { isDone: matching.length <= limit }
        }),

      get: (key) =>
        Effect.sync(() => {
          const body = objects.get(key)

          return body === undefined
            ? Option.none()
            : Option.some(new Response(body).body as ReadableStream)
        }),

      list: (prefix, startAfter, limit) =>
        Effect.sync(() => {
          const keys = [...objects.keys()]
            .filter((key) => key.startsWith(prefix) && (startAfter === null || key > startAfter))
            .sort()

          return {
            isTruncated: keys.length > limit,
            objects: keys
              .slice(0, limit)
              .map((key) => ({ key, uploadedAt: uploaded.get(key) ?? 0 }))
          }
        }),

      put: (key, body) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis

          objects.set(key, body)
          uploaded.set(key, now)
        })
    })
  }
)

const deleteBatchSize = 1000

function guarded<Value>(
  action: string,
  run: () => Promise<Value>
): Effect.Effect<Value, StorageError> {
  return Effect.tryPromise({
    try: run,
    catch: (cause) =>
      new StorageError({
        message: `Could not ${action} in the mail storage: ${
          cause instanceof Error ? cause.message : 'unknown error'
        }. Try again.`
      })
  }).pipe(
    Effect.timeoutOrElse({
      duration: '30 seconds',
      orElse: () =>
        Effect.fail(
          new StorageError({
            message: `Could not ${action} in the mail storage: it took longer than 30 seconds. Try again.`
          })
        )
    })
  )
}

export const RawMailStoreR2 = (bucket: R2Bucket): Layer.Layer<RawMailStore> =>
  Layer.succeed(
    RawMailStore,
    RawMailStore.of({
      delete: (keys) =>
        Effect.forEach(
          Array.from(
            { length: Math.ceil(keys.length / deleteBatchSize) },
            (unused, index) =>
              keys.slice(index * deleteBatchSize, (index + 1) * deleteBatchSize)
          ),
          (batch) => guarded('delete messages', () => bucket.delete([...batch])),
          { discard: true }
        ),

      // One list of at most `limit` keys (R2 lists at most 1000), and one
      // delete of them. The next call lists from the start again: what this
      // one deleted is gone.
      deleteByPrefix: (prefix, limit) =>
        Effect.gen(function* () {
          const page = yield* guarded('list messages', async () => {
            const listed = await bucket.list({
              limit: Math.min(limit, deleteBatchSize),
              prefix
            })

            return {
              keys: listed.objects.map((object) => object.key),
              truncated: listed.truncated
            }
          })

          if (page.keys.length > 0) {
            yield* guarded('delete messages', () => bucket.delete(page.keys))
          }

          return { isDone: !page.truncated }
        }),

      get: (key) =>
        guarded('read a message', () => bucket.get(key)).pipe(
          Effect.map((object) =>
            object === null
              ? Option.none()
              : Option.some(object.body as unknown as ReadableStream)
          )
        ),

      // R2 lists in key order; startAfter continues after a key.
      list: (prefix, startAfter, limit) =>
        guarded('list stored files', async () => {
          const listed = await bucket.list({
            limit: Math.min(limit, deleteBatchSize),
            prefix,
            ...(startAfter === null ? {} : { startAfter })
          })

          return {
            isTruncated: listed.truncated,
            objects: listed.objects.map((object) => ({
              key: object.key,
              uploadedAt: object.uploaded.getTime()
            }))
          }
        }),

      put: (key, body) =>
        guarded('save a message', () => bucket.put(key, body)).pipe(
          Effect.asVoid
        )
    })
  )
