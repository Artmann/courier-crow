import type { R2Bucket } from '@cloudflare/workers-types'
import { Context, Effect, Layer, Option, Schema } from 'effect'

export class StorageError extends Schema.TaggedError<StorageError>()(
  'StorageError',
  { message: Schema.String }
) {}

interface RawMailStoreShape {
  delete: (keys: readonly string[]) => Effect.Effect<void, StorageError>
  get: (
    key: string
  ) => Effect.Effect<Option.Option<ReadableStream>, StorageError>
  put: (
    key: string,
    body: ReadableStream | Uint8Array
  ) => Effect.Effect<void, StorageError>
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

      get: (key) =>
        Effect.sync(() => {
          const body = objects.get(key)

          return body === undefined
            ? Option.none()
            : Option.some(new Response(body).body as ReadableStream)
        }),

      put: (key, body) =>
        Effect.tryPromise({
          try: async () => {
            objects.set(
              key,
              body instanceof Uint8Array
                ? body
                : new Uint8Array(await new Response(body).arrayBuffer())
            )
          },
          catch: () =>
            new StorageError({
              message: `Could not store "${key}". Try again.`
            })
        })
    })
  }
)

const timeout = '30 seconds'
const deleteBatchSize = 1000

function guarded<A>(
  action: string,
  run: () => Promise<A>
): Effect.Effect<A, StorageError> {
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
      duration: timeout,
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
            (_, index) =>
              keys.slice(index * deleteBatchSize, (index + 1) * deleteBatchSize)
          ),
          (batch) => guarded('delete messages', () => bucket.delete([...batch])),
          { discard: true }
        ),

      get: (key) =>
        guarded('read a message', () => bucket.get(key)).pipe(
          Effect.map((object) =>
            object === null
              ? Option.none()
              : Option.some(object.body as unknown as ReadableStream)
          )
        ),

      put: (key, body) =>
        guarded('save a message', () =>
          bucket.put(
            key,
            body as unknown as Parameters<R2Bucket['put']>[1]
          )
        ).pipe(Effect.asVoid)
    })
  )
