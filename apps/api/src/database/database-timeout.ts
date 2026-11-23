import { Effect, Schema } from 'effect'

export class DatabaseTimeout extends Schema.TaggedError<DatabaseTimeout>()(
  'DatabaseTimeout',
  { operation: Schema.String }
) {}

// Every public repository method runs through this, so a stuck D1 query ends
// as a failure after 10 seconds instead of holding the request open.
export function withDatabaseTimeout(
  operation: string
): <Value, Failure, Requirements>(
  effect: Effect.Effect<Value, Failure, Requirements>
) => Effect.Effect<Value, Failure | DatabaseTimeout, Requirements> {
  return (effect) =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration: '10 seconds',
        orElse: () => Effect.fail(new DatabaseTimeout({ operation }))
      })
    )
}

// Wraps one repository method so it fails with DatabaseTimeout when it takes
// longer than 10 seconds.
export function timed<Arguments extends readonly unknown[], Value, Failure>(
  operation: string,
  run: (...args: Arguments) => Effect.Effect<Value, Failure>
): (...args: Arguments) => Effect.Effect<Value, Failure | DatabaseTimeout> {
  return (...args) => run(...args).pipe(withDatabaseTimeout(operation))
}
