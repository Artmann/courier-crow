# Slice 3: series

## Context

The original brief asked for timed mail to new users: a welcome, tips after a few days, a check-in after a week. Slice 2 lets an app send one mail now. This slice lets an app enrol a person in a series of mails that go out over days, with unsubscribe handled for it.

Cloudflare's sending is for transactional mail only, so series go through a second provider. The owner asked to build without design questions, so every choice below is my call and can be reversed.

## Decisions (all my calls)

| Topic | Decision | Why |
|---|---|---|
| Where the content lives | In the app's code. The client renders every step when it enrols the person and sends them all to Mailbox | Same model as slice 2. The Worker is a prebuilt bundle and cannot run the app's templates later. |
| Cost of that choice | A step's content is fixed at enrolment. It cannot use data that only exists later | Accepted. The app can cancel an enrolment and enrol again with new content. |
| Scheduling | A table of due sends and a Cron Trigger every 5 minutes | No new Cloudflare product to depend on. Easy to test with a clock. A step goes out at most 5 minutes late. |
| Provider | Resend, through its HTTP API, behind the existing `MailSender` interface. One provider key per deployment, stored as a Worker secret | Resend allows marketing mail to people who signed up, has a simple API, and a free tier that fits side projects. SES can be added later behind the same interface. |
| Without a provider | Series are refused with a message that says why | Sending series through Cloudflare would risk the account. |
| Unsubscribe | Every series mail carries a `List-Unsubscribe` header (one-click and mailto) and a footer link. Unsubscribing stops that app's series for that address | Required by mailbox providers, and by law in most places. |
| Public unsubscribe page | `https://<app.hostname>/u/<token>`, opened by a second Access application on that path with a bypass policy | The app sits behind Access. Recipients are not signed in. |
| Mailto unsubscribe | `unsubscribe+<token>@<domain>`, handled by the inbound mail handler | Works even if the page is unreachable. |
| Scope of an unsubscribe | Per app and address. It does not block transactional mail | A password reset must still arrive. |
| Limits | 10 steps per series, 90 days at most between enrolment and the last step, one recipient per enrolment | Bounds storage and keeps a mistake small. |
| Provider rate limit | A step Resend refuses with a rate-limit 429 goes back to `scheduled` 15 minutes later, at most 5 times (counted in `attempts`), then fails with the rate-limit notice; the run stops after any 429. A daily or monthly quota 429 is an account problem: the step goes back unchanged and series pause with `Resend's sending quota is used up`. No other failure is tried again; an uncertain outcome never is | A limit is temporary and says nothing about the mail; losing a step to it for good was too harsh. A used-up quota would use up the whole backlog in a few runs. Other refusals would fail again. |
| Unsubscribe tokens | 32 random bytes in lower-case base32 (52 characters) | Case-insensitive, so a server that changes the case of the mailto address cannot break it; `unsubscribe+<token>` is the 64 characters a local part may have. |

## Goals, non-goals, anti-goals

**Goals**
- An app enrols a person with one call and can cancel with one call.
- Steps go out on time, once, and stop when the person unsubscribes or the app cancels.
- The owner sees each enrolment and its steps in the web app.

**Non-goals**
- Segments, lists, broadcasts to many people, A/B tests, open and click tracking.
- Editing series in the web app.
- Bounce and complaint handling from the provider (a later slice; noted as a gap).

**Anti-goals**
- A series mail without a working unsubscribe.
- A step sent twice, or sent after an unsubscribe or cancel.
- The public unsubscribe path exposing anything else of the app.

## What the user writes

```ts
// mail.config.ts (additions)
apps: {
  shop: {
    domain: 'acme.dev',
    senders: ['no-reply', 'hello'],
    series: { from: 'hello', postalAddress: 'Acme, 1 Main St, Dublin' },
    viewers: ['chris']
  }
},
series: { provider: 'resend' }
```

`postalAddress` is put in the footer (required by anti-spam law in the US and elsewhere).

Once: `mailbox set-secret RESEND_API_KEY` (asks for the value, stores it as a Worker secret).

In the app:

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

## Design

### Core
- Config: `apps.<name>.series?: { from: string (one of the app's senders); postalAddress: string }` and top-level `series?: { provider: 'resend' }`. An app with `series` needs the top-level provider.
- Durations: `'<n> minutes' | '<n> hours' | '<n> days'`, parsed by one pure function shared by client and API.
- Changes: `SetAppSeries { name, series | null }`.

### API
- Tables: `enrollments(id, app_name, key, series_name, to_address, state: active|finished|cancelled|unsubscribed, created_at, UNIQUE(app_name, key))`, `enrollment_steps(id, enrollment_id, position, due_at, subject, state: scheduled|queued|sent|failed|skipped, outcome_uncertain, failure_reason, provider_message_id, queued_at, sent_at)`, `suppressions(app_name, address, reason: unsubscribed, created_at, PK(app_name, address))`, `unsubscribe_tokens(token PK, app_name, address, created_at)`.
- `POST /api/series/enrollments` (sending app): body `{ key, series, steps: [{ after, html, subject, text }], to }`. Validates limits. Idempotent on `(app, key)`: the same key returns the existing enrolment; different content with the same key is refused. A suppressed address is accepted and stored as `unsubscribed` with no steps scheduled, so the app does not need to know. Bodies go to R2 under `series/<domain>/<enrollment id>/<position>.html|.txt`.
- `DELETE /api/series/enrollments/:key` (sending app): `active → cancelled`, remaining `scheduled` steps become `skipped`. Safe to repeat.
- `GET /api/series/enrollments/:key` (sending app): state and steps.
- The 5-minute scheduled handler: selects due `scheduled` steps of `active` enrolments (at most 100 per run), claims each with one conditional update, re-checks the suppression list and the enrolment state, adds the footer and headers, sends through the series provider, records the outcome. When the last step is done the enrolment becomes `finished`. Steps of one enrolment go out in order: a step is due only when no earlier step of its enrolment is still `scheduled` or `queued`, so a run sends at most one step of each enrolment, and a step put back by a retry holds the later ones. A step more than 7 days late is `skipped` with `too late to send`; a later step still goes out on its own time. Without a provider key a run claims nothing. A send refused because of the account (no key at send time, HTTP 401 or 403) puts the step back to `scheduled` with its `due_at` unchanged, stops the run and pauses series: the reason and time are kept in `deployment_settings` and shown on the app's Series tab as `Series are paused: <reason>. Nothing is lost; steps go out when this is fixed.` until a send works. (Changed while building: the no-key pause is set only while a scheduled step of an active enrolment exists and ends on the first run that has a key; time spent paused does not count toward the 7-day rule, which compares against the later of `due_at` and `series_unblocked_at`.) After an uncertain outcome the run records it and stops. A step that could not be prepared (storage, database, a defect before the provider call) goes back 15 minutes later, counted like a 429, and fails with `could not be prepared` after 5. A 429 from the provider sends the step back to `scheduled` with `due_at` 15 minutes later, at most 5 times, then it is `failed` with the rate-limit notice. Any other definite failure marks the step `failed` and the series continues with the next step. An uncertain outcome marks it failed and uncertain and is never retried on its own.
- Footer, added by the API to HTML and text: the postal address and `Unsubscribe` linking to the public page. Headers: `List-Unsubscribe: <https://…/u/<token>>, <mailto:unsubscribe+<token>@<domain>>` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click`.
- Public routes, no sign-in: `GET /u/:token` shows a small page `Unsubscribe <address> from <app> mail?` with one button; `POST /u/:token` (also used by one-click) records the suppression, sets that address's active enrolments for the app to `unsubscribed` and their scheduled steps to `skipped`, and shows `You are unsubscribed. You will still get mail about your account.` Unknown token: the same success page (do not reveal whether a token exists). These are the only routes that skip the identity check, they accept no other input, and they are rate limited per token by being idempotent.
- Inbound: mail to `unsubscribe+<token>@<domain>` is handled the same way and not stored as mailbox mail.
- `ResendSender`: `MailSender` implementation over `https://api.resend.com/emails` with a 30 second timeout; definite versus uncertain outcomes by status code (4xx definite, 429 definite with the rate-limit notice, 5xx and network uncertain). The key comes from the Worker secret `RESEND_API_KEY`. Without it, enrolment is refused.
- People: `GET /api/apps/:name/enrollments?cursor&state` and `GET /api/apps/:name/enrollments/:id` (viewers), `GET /api/apps/:name/suppressions`, `DELETE /api/apps/:name/suppressions/:address` (viewers; removing a suppression is logged with who did it).
- Retention: bodies of finished, cancelled or unsubscribed enrolments are deleted after 30 days, like transactional bodies.

### CLI
- Plan and deploy learn `SetAppSeries` and the series provider.
- `mailbox set-secret <NAME>`: only `RESEND_API_KEY` is accepted for now; reads the value from a hidden prompt (or stdin when piped) and runs `wrangler secret put` against the deployed Worker. Never echoes or stores it.
- Deploy creates a second Access application for `<app.hostname>/u/*` with a bypass policy when any app has `series`, and removes it when none has. Shown in the plan as `+ open the unsubscribe page at mail.acme.dev/u/ to everyone`.
- If an app has `series` and the secret is not set, deploy finishes and warns: `Series for shop will not send until you run mailbox set-secret RESEND_API_KEY.`

### Client
- `mail.enroll({ key, series, steps, to })`, `mail.cancelEnrollment(key)`, `mail.getEnrollment(key)`. Steps take `template` or `html` and `text`, rendered at call time.

### Web
- App page gets tabs: `Sent` (slice 2 log), `Series`, `Unsubscribed`.
- `Series`: enrolments with recipient, series name, state, next step time. Details show each step with its time, state and stored content.
- `Unsubscribed`: addresses with date, and `Allow again` behind a confirmation `Only do this if the person asked to get these mails again.`

### Error messages

| Situation | Message |
|---|---|
| No provider configured | `Series need a mail provider that allows them. Add series: { provider: 'resend' } to mail.config.ts, deploy, and run mailbox set-secret RESEND_API_KEY.` |
| Secret missing at enrol time | `Series are not set up yet: RESEND_API_KEY is missing. Run mailbox set-secret RESEND_API_KEY.` |
| App has no series settings | `shop is not set up for series. Add series: { from, postalAddress } to the app in mail.config.ts and deploy.` |
| Too many steps | `A series can have at most 10 steps. This one has 12.` |
| Step too far out | `The last step is 120 days after enrolment. The limit is 90 days.` |
| Steps not in order | `Steps must be in order of time. Step 3 (2 days) comes before step 2 (5 days).` |
| Bad duration | `"3 weeks" is not a duration. Use minutes, hours or days, for example "3 days".` |
| Key reused with different content | `key "<key>" was already used for a different enrolment. Use a new key.` |
| Postal address missing | `Series for shop need a postalAddress. It is shown in the footer of every mail.` |

## Verification

- Tests with a test clock for the scheduler: steps go out when due, once; cancel and unsubscribe stop later steps; a suppressed address is never sent to; two overlapping scheduler runs send each step once.
- Tests for the public routes: no sign-in needed, nothing else reachable under `/u/`, unknown token looks the same as a known one.
- Tests for footer and headers on HTML and text.
- CLI tests with the fakes for the bypass application and `set-secret`.
- Not verified against real services: Resend's API responses, an Access bypass application on a path, `wrangler secret put` for the deployed Worker. Added to the spike list.
