import { Schema } from 'effect'

export const DeliveryProblemKind = Schema.Literals(['blocked', 'bounced', 'complained', 'failed'])

// Why a recipient did not get mail that was sent, or that they marked it as
// spam.
export const DeliveryProblem = Schema.Struct({
  // What the recipient's server answered.
  detail: Schema.NullOr(Schema.String),
  // Trying again cannot help.
  isPermanent: Schema.Boolean,
  kind: DeliveryProblemKind,
  occurredAt: Schema.String,
  recipient: Schema.String
})
