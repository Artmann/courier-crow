import { Effect, Schema } from 'effect'

// Errors every endpoint can answer with. The body is only { message }.

export class Forbidden extends Schema.Error<Forbidden>('Forbidden')(
  { message: Schema.String },
  { httpApiStatus: 403 }
) {}

export class NotFound extends Schema.Error<NotFound>('NotFound')(
  { message: Schema.String },
  { httpApiStatus: 404 }
) {}

export class NotSignedIn extends Schema.Error<NotSignedIn>('NotSignedIn')(
  { message: Schema.String },
  { httpApiStatus: 401 }
) {}

export class SomethingWentWrong extends Schema.Error<SomethingWentWrong>(
  'SomethingWentWrong'
)({ message: Schema.String }, { httpApiStatus: 500 }) {}

export const notSignedInMessage = 'Sign in to continue.'
export const somethingWentWrongMessage =
  'Something went wrong on our side. Try again in a moment.'

export type ReplyError = Forbidden | NotFound | NotSignedIn | SomethingWentWrong

function isReplyError(error: unknown): error is ReplyError {
  return (
    error instanceof Forbidden ||
    error instanceof NotFound ||
    error instanceof NotSignedIn ||
    error instanceof SomethingWentWrong
  )
}

function failSomethingWentWrong(
  cause: unknown
): Effect.Effect<never, SomethingWentWrong> {
  return Effect.logError('Request failed', cause).pipe(
    Effect.andThen(
      Effect.fail(new SomethingWentWrong({ message: somethingWentWrongMessage }))
    )
  )
}

// Lets the errors an endpoint declares through. Everything else (SqlError,
// DatabaseTimeout, StorageError, defects) is logged and replaced by a message
// that tells nothing about the inside.
export function answerFailures<Value, Failure, Requirements>(
  effect: Effect.Effect<Value, Failure, Requirements>
): Effect.Effect<Value, ReplyError, Requirements> {
  return effect.pipe(
    Effect.catch((error) =>
      isReplyError(error) ? Effect.fail(error) : failSomethingWentWrong(error)
    ),
    Effect.catchDefect(failSomethingWentWrong)
  )
}
