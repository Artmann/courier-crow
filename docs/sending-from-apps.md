# Sending mail from your app

Apps can send mail such as sign-up confirmations, password resets and receipts through the same deployment. The templates stay in your app's code; Courier Crow sends what the app renders and keeps a log of it. Cloudflare's sending is for transactional mail only: do not send newsletters or marketing mail this way.

## Declare the app

```ts
// mail.config.ts
export default defineMail({
  app: { hostname: 'mail.acme.dev' },
  apps: {
    shop: {
      // The domain the app sends from. It must be under domains.
      domain: 'acme.dev',
      // The addresses it may send as: no-reply@acme.dev and
      // receipts@acme.dev. They need not be mailboxes.
      senders: ['no-reply', 'receipts'],
      // The people who see the app's log in the web app.
      viewers: ['chris']
    }
  },
  domains: { 'acme.dev': { mailboxes: { hello: { people: ['chris'] } } } },
  people: { chris: { email: 'chris@example.com', name: 'Chris' } }
})
```

App names use lower-case letters, digits and dashes. The plan shows the app in an Apps section, for example `+ add app shop (sends as no-reply@acme.dev, receipts@acme.dev)`. When sending is not set up for the app's domain yet, the plan says `! sending is not set up for acme.dev yet; shop cannot send until it is`.

## Deploy

Deploy creates a Cloudflare Access service token for the app, named `courier-crow app shop mail.acme.dev`, and lets it through a policy `Courier Crow apps`. At the end it prints, once:

```
App shop can now send mail. Store these in the app's environment. The secret is shown only once.
  COURIER_CROW_URL=https://mail.acme.dev
  COURIER_CROW_CLIENT_ID=…
  COURIER_CROW_CLIENT_SECRET=…
```

Put the three values in the app's environment. The CLI does not store the secret anywhere. If a deploy stops before the app got its token, the next deploy deletes the unused token, creates a new one, says `App shop got new credentials because the previous deploy did not finish.` and prints the values. If it fails with `Could not save the credentials of shop. ...`, run deploy again; if that prints no credentials for shop, run `bunx couriercrow rotate-app-secret shop`.

Deploy prints the secret only in a terminal. Without one, for example in CI, it gives the app no token and says `App shop needs credentials. Run bunx couriercrow deploy from a terminal to create and see them.`; the rest of the deploy still runs. So add a new app with a deploy from your terminal.

The plan also shows `- delete unused credentials of <app>` for app tokens that no app uses any more (for example after a rotate whose clean-up failed), and `~ move shop to <domain>` when an app's domain changes; deploy cleans up and moves them. When `app.hostname` changes, the new Access application lets no app token through, so the plan shows `~ give shop new credentials (the app moved to <hostname>)` for each app, and deploy prints the new values: update each app's environment.

## Send from the app

Install the client in the app with `bun add @couriercrow/client` (or npm, pnpm or yarn). It uses plain `fetch`, so it runs in Node, Bun, Workers and edge runtimes.

The client has two entries:

- `@couriercrow/client` takes `html` and `text`. It has no reference to React or React Email, so it bundles in any app.
- `@couriercrow/client/react` has the same `createMailClient`, which also takes a React Email `template`. It imports `@react-email/render`, so install `@react-email/render` and `react` in the app to use it.

```ts
import { createMailClient } from '@couriercrow/client/react'
import { ResetPassword } from './emails/reset-password'

const mail = createMailClient({
  clientId: process.env.COURIER_CROW_CLIENT_ID,
  clientSecret: process.env.COURIER_CROW_CLIENT_SECRET,
  url: process.env.COURIER_CROW_URL
})

const result = await mail.send({
  from: 'no-reply@acme.dev',
  idempotencyKey: `reset-${user.id}-${token.id}`,
  replyTo: 'hello@acme.dev',
  subject: 'Reset your password',
  template: <ResetPassword name={user.name} url={resetUrl} />,
  templateName: 'reset-password',
  to: user.email
})
```

Instead of `template`, pass `html` and `text`; that is all the base entry takes. Each message goes to one address. HTML and text are at most 500 KB each. `examples/shop` is a small working example.

**Idempotency keys.** Every message needs an `idempotencyKey`, unique within the app, for example the id of the thing the mail is about. Sending again with the same key never sends a second mail: a sent message gives the first result again, and a message that is being sent answers `This message is being sent. Try again in a moment.` A key used again for a different message is refused.

**Results.** `send` gives one of:

- `{ id, state: 'sent' }`: Cloudflare accepted the mail for delivery. It can still bounce later: `getMessage(id)` then lists it in `deliveryProblems`, and the log shows it.
- `{ id, state: 'failed', isOutcomeUncertain: false, notice }`: it was not sent. `notice` says why. Sending again with the same key tries again.
- `{ id, state: 'failed', isOutcomeUncertain: true, notice }`: it is not known whether it went out, for example after a timeout. Sending again with the same key is refused with `This message may already have been sent. Pass allowDuplicate to send it again.` Check first, then pass `allowDuplicate: true`.

When Courier Crow cannot be reached or does not answer within 90 seconds, `send` gives an uncertain failure with `id: null` instead of throwing. Problems with the message itself (a sender the app may not use, a missing key, a body that is too large) throw a `MailClientError` with Courier Crow's message. Wrong credentials throw `Courier Crow rejected this app's credentials. ...`. The client never retries on its own; `getMessage(id)` reads a message back.

A `MailClientError` has the HTTP `status` of Courier Crow's answer (0 when there was none), so the app can tell a message that is still being sent from one that is not valid:

```ts
import { MailClientError } from '@couriercrow/client'

try {
  await mail.send(message)
} catch (error) {
  if (error instanceof MailClientError && error.status === 409) {
    // Being sent, or it may already have been sent: try again later, or
    // check first and pass allowDuplicate.
  } else if (error instanceof MailClientError && error.status === 422) {
    // The message is not valid: fix it, then send it with a new key.
  } else {
    throw error
  }
}
```

**Always pass `templateName`.** Without it the client uses the component's name, and a minified build can rename the component. The name is part of the message's content hash, so a renamed template makes a retry with the same key look like a different message, which is refused.

## The log

People listed as `viewers` see the app under Sent by apps in the web app. The log lists what the app sent, newest first: time, recipient, subject, template and state (Sent, Not delivered, Marked as spam, Failed, May have been sent, Sending…), with All and Failed filters and a search on recipient and subject. A message opens with its details, the notice of a failed send, and the HTML (sandboxed, with its images unless you block them) and the plain text. The HTML and text are kept for 30 days; after that the message says `The content of this message is no longer stored.` The log rows are kept.

Removing an app from the config deletes its token, so it can no longer send. Its log rows are kept and show again if the app is added back under the same name.

## Rotate a secret

```bash
bunx couriercrow rotate-app-secret shop
```

It asks `Rotate the secret of shop? The current secret stops working at once. (yes/no)`, then creates a new token, switches the app to it, prints the new values and then deletes the old token. Update the app's environment right away. It needs a terminal. If it says `Could not save the new secret of shop. The current secret still works. ...`, nothing changed for the app. If it says `Could not confirm that the new credentials of shop were saved. ...`, Courier Crow did not answer, so the app may already need the new secret, which was not printed: if the app can no longer send, run the rotate again. If only deleting the old token fails, it says so, the old secret no longer sends, and the next deploy cleans it up.

## Sending a series

A series is a few mails that go out over days to one person, for example a welcome now, tips after 3 days and a check-in after a week. Cloudflare's sending is for transactional mail only, so series go through a second provider: [Resend](https://resend.com). An app enrols a person with one call and can cancel with one call. Every series mail has an unsubscribe link and header, and Courier Crow handles the unsubscribe.

### Set up the provider

1. Create a Resend account, add your domain there and verify it, and create an API key that can send. Until the domain is verified, Resend is in test mode: it answers 403 to mail for anyone but your own address, and Courier Crow takes a 403 as a problem with the account, so it pauses every series until the domain is verified.
2. Name the provider in `mail.config.ts` and give each app that sends series its settings:

   ```ts
   apps: {
     shop: {
       domain: 'acme.dev',
       senders: ['no-reply', 'hello'],
       // Series go out from hello@acme.dev. The postal address is in the
       // footer of every mail, as anti-spam law asks for.
       series: { from: 'hello', postalAddress: 'Acme, 1 Main St, Dublin' },
       viewers: ['chris']
     }
   },
   series: { provider: 'resend' }
   ```

   `from` must be one of the app's senders. An app with `series` needs `series: { provider: 'resend' }`.

3. Deploy. The plan shows `+ send series through Resend`, a line for each app's series, and `+ open the unsubscribe page at mail.acme.dev/u/ to everyone`: deploy adds a second Access application for `mail.acme.dev/u/*` with a bypass policy, because the people who get your mail are not signed in. Nothing else of the app is open. Every deploy checks that this application covers `mail.acme.dev/u/*` and nothing more. If it covers more (for example after someone changed it in the Cloudflare dashboard), the plan shows `- remove the open-to-everyone rule of the unsubscribe page at mail.acme.dev/u/ (its application covers …)`, and deploy removes that rule and stops with `The unsubscribe page application covered more than /u/. Its open-to-everyone rule was removed. Run deploy again to recreate it.` When no app has series any more, deploy keeps the page open while mail already sent links to it (`~ keep the unsubscribe page open until <date> (mail already sent links to it)`), and removes it after that.

4. Store the key once:

   ```bash
   bunx couriercrow set-secret RESEND_API_KEY
   ```

   It asks for the value without showing it, or reads it from stdin when you pipe it in (`bunx couriercrow set-secret RESEND_API_KEY < key.txt`). It runs `wrangler secret put` against the deployed Worker and passes the value on wrangler's stdin only: it is never printed, logged or written to disk. Deploy the app first. Until the key is set, deploy ends with `Series for shop will not send until you run bunx couriercrow set-secret RESEND_API_KEY.` and enrolling is refused with `Series are not set up yet: RESEND_API_KEY is missing. Run bunx couriercrow set-secret RESEND_API_KEY.`

### Enrol and cancel

```ts
await mail.enroll({
  key: `onboarding-${user.id}`,
  series: 'onboarding',
  steps: [
    { after: '0 minutes', subject: 'Welcome', template: <Welcome name={user.name} /> },
    { after: '3 days', subject: 'Three tips', template: <Tips /> },
    { after: '7 days', subject: 'How is it going?', template: <CheckIn /> }
  ],
  to: user.email
})

await mail.cancelEnrollment(`onboarding-${user.id}`)
```

`after` is the time from the enrolment: minutes, hours or days, for example `'3 days'`. Steps go in order of time. A step takes `html` and `text`, or a `template` with `@couriercrow/client/react`. The client renders every step when you call `enroll` and sends them all to Courier Crow, so **a step's content is fixed at enrolment**: it cannot use data that only exists later. To change it, cancel and enrol again with a new key.

`enroll` gives the enrolment: `{ id, key, series, state, steps, to, createdAt }`, with each step's `dueAt` and `state`. Enrolling again with the same key and content gives the same enrolment, so a retry is safe; the same key with other content is refused with `key "<key>" was already used for a different enrolment. Use a new key.` When Courier Crow does not answer, `enroll` and `cancelEnrollment` give `{ id: null, isOutcomeUncertain: true, notice, state: 'unknown' }` instead of throwing; doing it again with the same key is safe. `getEnrollment(key)` reads one back. Mistakes throw a `MailClientError` before anything is sent, with the same messages the API uses, for example `"3 weeks" is not a duration. Use minutes, hours or days, for example "3 days".`

`examples/shop/enroll.tsx` is a working example.

### What recipients see

Steps go out every 5 minutes: a step is at most about 5 minutes late. The steps of one enrolment go out in order, one per run, so a step that is held back holds the later ones too. A step more than 7 days late (after a long outage) is skipped with `too late to send`; a later step still goes out on its own time. Time series spend paused (no key, a refused key, a used-up quota, a 429 that Courier Crow cannot read) does not count toward the 7 days: a step due during the pause is late only from the moment the pause ended, and a step due before it is late by the time before the pause plus the time since. So a step that was already more than 7 days late when the pause began is still skipped. A missing-key pause ends on the first run after `bunx couriercrow set-secret RESEND_API_KEY`; the others end with the first mail that goes out. Any pause also ends at the start of a run when no active enrolment has a step left to send. While series are paused, the app's Series tab says `Series are paused: <reason>. Nothing is lost; steps go out when this is fixed.` Every mail has a footer with your postal address and an `Unsubscribe` link, and the headers `List-Unsubscribe` (the page and an `unsubscribe+…@acme.dev` address) and `List-Unsubscribe-Post: List-Unsubscribe=One-Click`, so mail programs show their own unsubscribe button.

The link opens a small page on `mail.acme.dev/u/…` that asks `Unsubscribe kim@example.com from shop mail?` with one button. After the button, or a one-click unsubscribe from the mail program, or a mail to the unsubscribe address, it says `You are unsubscribed. You will still get mail about your account.` An unsubscribe stops every series of that app for that address. It does not stop transactional mail: a password reset still arrives. Enrolling an address that unsubscribed is accepted, but the enrolment is `unsubscribed` and nothing is sent, so your app does not need to know.

### In the web app

The app's page has three tabs. **Sent** is the log. **Series** lists the enrolments with recipient, series, state (Active, Finished, Cancelled, Unsubscribed) and the time of the next step; an enrolment opens with each step's time, state and stored content. A step that failed says why; a failed step is not tried again, and the series goes on with the next step. The exception is Resend's rate limit (a 429 whose answer names `rate_limit_exceeded`): such a step goes back to scheduled 15 minutes later, up to 5 times, and fails only after that, and the run stops there. A used-up daily or monthly quota pauses series instead (`Resend's sending quota is used up`), and so does any other 429 (`Resend is refusing sends (HTTP 429)`): no step is used up, and they go out once Resend takes mail again. A step whose outcome is not known shows `May have been sent` and is never sent again. **Unsubscribed** lists the addresses that unsubscribed, with **Allow again** behind the question `Only do this if the person asked to get these mails again.` Courier Crow records who allowed an address again.

The stored content of an enrolment is deleted 30 days after it finished, was cancelled or was unsubscribed. The rows stay.

### Limits

- At most 10 steps per series, and the last step at most 90 days after enrolment.
- One recipient per enrolment.
- The key is at most 200 characters, the series name at most 100.
- Each step's HTML and text at most 500 KB each, the subject at most 1000 characters.
- At most 40 steps go out per 5 minutes (480 an hour), so one run stays within D1's query limit, with a short pause between sends to stay under Resend's rate limit. A rate-limited step can go out up to 75 minutes late; the later steps of its enrolment wait for it.
