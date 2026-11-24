# Slice 2: transactional mail

## Context

Slice 1 gives each side project mailboxes that people read and answer in the web app. The next need from the original brief is transactional mail: sign-up confirmations, password resets, receipts. Today each project would add a paid provider for that. This slice lets an app send those mails through the same Mailbox deployment, with the templates living in the app's own code, and gives the owner a log of what was sent.

The owner asked to keep building without design questions, so every choice below is my call. Each is marked so it can be reversed.

## Decisions (all my calls)

| Topic | Decision | Why |
|---|---|---|
| Where templates live | In the app's own code, rendered by the client library before sending | The Worker is a prebuilt bundle. Shipping user templates into it would need a per-user build. Rendering in the app keeps deploy simple and lets the app use its own components. |
| Template format | React Email components, or plain `{ html, text }` | The original plan named React Email. Plain content keeps non-React apps working. |
| How an app authenticates | A Cloudflare Access service token per app, created by `deploy` | Access already sits in front of the hostname, and the Worker already recognises service tokens. No second key system. |
| Declared in config | `apps`: a name, the domain, the sender addresses it may use, who may view its log | Same model as mailboxes: declared, planned, deployed. |
| Sender addresses | Any address on the app's domain, listed in config. It need not be a mailbox | `no-reply@` style senders are normal for transactional mail. |
| Recipients | Exactly one `to` per message, no cc or bcc | Transactional mail goes to one person. It keeps the log and idempotency simple. |
| Idempotency | Required key per message, unique per app | Apps retry. A key makes a retry safe. |
| Unknown outcome | Same rule as slice 1: stored as failed and uncertain, and a retry with the same key is refused unless the app passes `allowDuplicate` | A duplicate receipt is worse than a visible failure. |
| What is stored | One row per message, and the rendered HTML and text in R2 for 30 days | The log must show what was sent. Thirty days bounds storage. |
| Who sees the log | People listed as `viewers` of the app in config, in the web app | Access is already per person. |
| Marketing mail | Out of scope. The API refuses nothing by content, but the README says Cloudflare's sending is transactional only | Series are slice 3 and need a second provider. |

## Goals, non-goals, anti-goals

**Goals**
- An app sends a templated mail with one function call and gets a clear result.
- A retry never sends a duplicate by accident.
- The owner can see what each app sent, to whom, when, and whether it failed.

**Non-goals**
- Templates stored or edited in Mailbox.
- Bulk or marketing sends, unsubscribe handling, scheduling (slice 3).
- Open or click tracking.
- Bounce events (still a known gap).

**Anti-goals**
- An app key that can read mailbox mail. An app can only send and read its own log entries.
- A send endpoint reachable without Access.

## What the user writes

```ts
// mail.config.ts
export default defineMail({
  app: { hostname: 'mail.acme.dev' },
  apps: {
    shop: {
      domain: 'acme.dev',
      senders: ['no-reply', 'receipts'],
      viewers: ['chris']
    }
  },
  domains: { 'acme.dev': { mailboxes: { hello: { people: ['chris'] } } } },
  people: { chris: { email: 'chris@example.com', name: 'Chris' } }
})
```

`mailbox deploy` creates a service token for `shop` and prints its client id and secret once:

```
App shop can now send mail. Store these in the app's environment. The secret is shown only once.
  MAILBOX_URL=https://mail.acme.dev
  MAILBOX_CLIENT_ID=…
  MAILBOX_CLIENT_SECRET=…
```

In the app:

```ts
import { createMailClient } from '@mailbox/client'
import { ResetPassword } from './emails/reset-password'

const mail = createMailClient({
  clientId: process.env.MAILBOX_CLIENT_ID,
  clientSecret: process.env.MAILBOX_CLIENT_SECRET,
  url: process.env.MAILBOX_URL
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
// result: { id, state: 'sent' } | { id, state: 'failed', notice, isOutcomeUncertain }
```

`template` may be replaced by `html` and `text`.

## Design

### `packages/client` (new, `@mailbox/client`)

- No Effect dependency. Plain `fetch`, works in Node, Bun, Workers and edge runtimes.
- `createMailClient(options)` returns `{ send, getMessage }`.
- `send` renders a React Email component with `@react-email/render` (optional peer dependency, imported only when `template` is given) to HTML and plain text, then posts to the API with the Access service-token headers.
- Every request has a 90 second timeout, longer than the API's own bound for a send (30 seconds for the provider, 20 seconds for storing the bodies). Network failure and timeout return `{ state: 'failed', isOutcomeUncertain: true, notice }` without throwing, so the app can decide. Validation errors (bad address, missing key) throw `MailClientError` with the API's message.
- The client never retries on its own.

### API (`apps/api`)

- Identity gains a third caller: `SendingApp { name }`, a service token whose client id matches an app row. `DeployClient` and `Person` are unchanged.
- `POST /api/transactional/messages` (caller must be a `SendingApp`):
  body `{ allowDuplicate?, from, html, idempotencyKey, replyTo?, subject, templateName, text, to }`.
  - `from` must be `<sender>@<app domain>` for a sender listed for that app, else 422.
  - `to` and `replyTo` are validated addresses. Subject at most 1000 characters. HTML and text at most 500 KB each.
  - Idempotency: one conditional insert on `(app, idempotency_key)` claims the key. If the key exists: `sent` returns the stored result with 200; `queued` returns 409 `This message is being sent. Try again in a moment.`; `failed` and definite retries the send; `failed` and uncertain returns 409 `This message may already have been sent. Pass allowDuplicate to send it again.` unless `allowDuplicate` is true.
  - Stores the rendered HTML and text in R2 under `transactional/<domain>/<id>.html` and `.txt`, then sends through the existing `MailSender`, then records the outcome. The row is written before the send, so a crash leaves a `queued` row, which the stuck-queued rule from slice 1 turns into uncertain after 5 minutes.
  - Response: `{ id, isOutcomeUncertain, notice, state }`.
- `GET /api/transactional/messages/:id` (the same app): the stored row.
- Log for people: `GET /api/apps` (apps the person may view) and `GET /api/apps/:name/messages?cursor&state&search` (50 per page, newest first, search on recipient and subject), `GET /api/apps/:name/messages/:id` (row plus the stored HTML and text if still kept).
- Admin: `CurrentState` and `Change` gain apps: `AddApp`, `RemoveApp`, `SetAppSenders`, `SetAppViewers`, `SetAppClient` (which service-token client id the app uses).
- Retention: the daily scheduled handler deletes stored bodies older than 30 days and marks the row's body as expired. Rows are kept.
- Removing an app from config deletes its client id (it can no longer send). Removing an app keeps its log rows; they are visible again if the app is added back under the same name.

### CLI (`packages/cli`)

- `planChanges` and `renderPlan` learn apps: `+ add app shop (sends as no-reply@acme.dev, receipts@acme.dev)`, `~ change senders of shop`, `- remove app shop (its log is kept)`.
- `deploy` creates one Access service token per new app (`mailbox app <name> <hostname>`), adds it to a non-identity Access policy `Mailbox apps`, tells the API the client id, and prints the three environment lines once. The secret is not stored anywhere by the CLI.
- `mailbox rotate-app-secret <name>`: creates a new token, switches the app to it, deletes the old one, prints the new values. Asks for confirmation.
- A domain used by an app must have sending set up; if sending is not onboarded, the plan says so next to the app.

### Web (`apps/web`)

- A `Sent by apps` section in the switcher lists apps the person may view.
- `/apps/:name`: the log as a table on desktop and cards on a phone: time, recipient, subject, template name, state. Filters: All, Failed. Search box.
- `/apps/:name/:id`: details, the notice for a failure, and the stored HTML shown through the same sanitiser and sandboxed frame as mailbox mail, with the plain text as a tab. After 30 days: `The content of this message is no longer stored.`

### Error messages

| Situation | Message |
|---|---|
| Sender not allowed | `shop cannot send as billing@acme.dev. Add "billing" to the senders of shop in mail.config.ts and deploy.` |
| Sender on another domain | `shop can only send from acme.dev addresses.` |
| Missing idempotency key | `Give every message an idempotencyKey, for example the id of the thing it is about. It makes retries safe.` |
| Key reused with different content | `idempotencyKey "<key>" was already used for a different message. Use a new key for a new message.` |
| Uncertain outcome on retry | `This message may already have been sent. Pass allowDuplicate to send it again.` |
| Caller is a person or the deploy client | `Only apps declared in mail.config.ts can send through this endpoint.` |
| App removed, a rotated-away secret, or any service token that is neither the deploy command's nor an app's (403 on every endpoint) | `These credentials are not in use. The app was removed from mail.config.ts, or its secret was rotated. Use the latest credentials from mailbox deploy or mailbox rotate-app-secret.` |
| Viewer without access | `You cannot view the log of shop. Ask the owner to add you to its viewers in mail.config.ts.` |
| Body too large | `The message is too large (<n> KB of HTML). Keep each of HTML and text under 500 KB.` |
| Client cannot reach the app | `Could not reach Mailbox at <url>. The message may or may not have been sent.` |
| Client credentials rejected | `Mailbox rejected this app's credentials. Check MAILBOX_CLIENT_ID and MAILBOX_CLIENT_SECRET, or run mailbox rotate-app-secret <name>.` |

## Verification

- Unit and API tests for every rule above, with the recording sender.
- Client tests against a fake `fetch`: success, validation error thrown, timeout returned as uncertain, React Email rendering.
- CLI tests with the stateful fakes: first deploy creates the token and prints the lines once; a second plan is empty; removing an app; rotating a secret.
- Web tests for the log list, filters, details and the expired-body state.
- An example app under `examples/shop` (a ten-line Bun script and one React Email template) that the README points to.
- Not verified: anything against real Cloudflare. Added to the spike list: a service token in a second non-identity policy; the size limit of `send_email` HTML bodies.
