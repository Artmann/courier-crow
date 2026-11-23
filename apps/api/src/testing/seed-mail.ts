import { Effect } from 'effect'

import { receiveMail } from '../receiving/receive-mail'

// Stores one of the .eml fixtures through the real receiving code, so tests
// read mail that was stored the way production stores it.
export function seedMail(
  fixture: string,
  recipient: string,
  receivedAt = new Date('2026-11-23T09:00:00Z')
) {
  return Effect.gen(function* () {
    const raw = new Uint8Array(
      yield* Effect.promise(() =>
        Bun.file(
          new URL(`../receiving/fixtures/${fixture}.eml`, import.meta.url)
        ).arrayBuffer()
      )
    )

    return yield* receiveMail({
      raw,
      receivedAt,
      recipient,
      sender: 'support@stripe.com',
      trustedAuthenticationHost: 'mx.cloudflare.net'
    })
  })
}
