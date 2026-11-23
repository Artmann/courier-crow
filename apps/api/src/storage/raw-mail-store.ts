import type { R2Bucket } from '@cloudflare/workers-types'
import { Context, Effect, Layer, Option, Schema } from 'effect'

export class StorageError extends Schema.TaggedError<StorageError>()(
  'StorageError',
  { message: Schema.String }
) {}

interface RawMailStoreShape {
  delete: (keys: readonly string[]) => Effect.Effect<void, StorageError>
  // Deletes every object whose key starts with the prefix. Callers end the
  // prefix with "/" so one mailbox never matches another.
  deleteByPrefix: (prefix: string) => Effect.Effect<void, StorageError>
  get: (
    key: string
  ) => Effect.Effect<Option.Option<ReadableStream>, StorageError>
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

    return RawMailStore.of({
      delete: (keys) =>
        Effect.sync(() => {
          for (const key of keys) {
            objects.delete(key)
          }
        }),

      deleteByPrefix: (prefix) =>
        Effect.sync(() => {
          for (const key of [...objects.keys()]) {
            if (key.startsWith(prefix)) {
              objects.delete(key)
            }
          }
        }),

      get: (key) =>
        Effect.sync(() => {
          const body = objects.get(key)

          return body === undefined
            ? Option.none()
            : Option.some(new Response(body).body as ReadableStream)
        }),

      put: (key, body) =>
        Effect.sync(() => {
          objects.set(key, body)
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

      deleteByPrefix: (prefix) =>
        Effect.gen(function* () {
          let cursor: string | undefined = undefined
          let isDone = false

          while (!isDone) {
            const page: { cursor?: string; keys: string[]; truncated: boolean } =
              yield* guarded('list messages', async () => {
                const listed = await bucket.list({
                  ...(cursor === undefined ? {} : { cursor }),
                  limit: deleteBatchSize,
                  prefix
                })

                return {
                  ...(listed.truncated ? { cursor: listed.cursor } : {}),
                  keys: listed.objects.map((object) => object.key),
                  truncated: listed.truncated
                }
              })

            if (page.keys.length > 0) {
              yield* guarded('delete messages', () => bucket.delete(page.keys))
            }

            cursor = page.cursor
            isDone = !page.truncated
          }
        }),

      get: (key) =>
        guarded('read a message', () => bucket.get(key)).pipe(
          Effect.map((object) =>
            object === null
              ? Option.none()
              : Option.some(object.body as unknown as ReadableStream)
          )
        ),

      put: (key, body) =>
        guarded('save a message', () => bucket.put(key, body)).pipe(
          Effect.asVoid
        )
    })
  )
