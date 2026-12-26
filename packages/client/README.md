# @couriercrow/client

Send transactional mail and series from your app through [Courier Crow](https://github.com/Artmann/courier-crow), a shared inbox for your side projects that runs in your own Cloudflare account.

The client uses plain `fetch`, so it runs in Node, Bun, Workers and edge runtimes.

## Install

```bash
bun add @couriercrow/client
```

npm, pnpm and yarn work too.

## Send a message

You need a deployed Courier Crow app and credentials for your app. Declare the app in `mail.config.ts` and run `crow deploy`; deploy prints the client id and secret once.

```ts
import { createMailClient } from '@couriercrow/client'

const mail = createMailClient({
  clientId: process.env.COURIER_CROW_CLIENT_ID,
  clientSecret: process.env.COURIER_CROW_CLIENT_SECRET,
  url: process.env.COURIER_CROW_URL
})

const result = await mail.send({
  from: 'no-reply@acme.dev',
  html: '<p>Use this link to reset your password.</p>',
  idempotencyKey: `reset-${user.id}-${token.id}`,
  subject: 'Reset your password',
  text: 'Use this link to reset your password.',
  to: user.email
})
```

Every message needs an `idempotencyKey` that is unique within the app. Sending again with the same key never sends a second mail.

## React Email

`@couriercrow/client/react` has the same `createMailClient`, which also takes a React Email `template`. Install `@react-email/render` and `react` in the app to use it. The base entry has no reference to React, so it bundles in any app.

## More

Results, errors, series and limits are described in [Sending mail from your app](https://github.com/Artmann/courier-crow/blob/main/docs/sending-from-apps.md).

## License

MIT
