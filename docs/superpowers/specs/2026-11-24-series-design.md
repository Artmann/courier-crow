# Slice 3: series

## Context

The original brief asked for timed mail to new users: a welcome, tips after a few days, a check-in after a week. Slice 2 lets an app send one mail now. This slice lets an app enrol a person in a series of mails that go out over days, with unsubscribe handled for it.

Cloudflare's sending is for transactional mail only, so series go through a second provider. The owner asked to build without design questions, so every choice below is my call and can be reversed.

## Decisions (all my calls)

| Topic | Decision | Why |
|---|---|---|
| Where the content lives | In the app's code. The client renders every step when it enrols the person and sends them all to Courier Crow | Same model as slice 2. The Worker is a prebuilt bundle and cannot run the app's templates later. |
| Cost of that choice | A step's content is fixed at enrolment. It cannot use data that only exists later | Accepted. The app can cancel an enrolment and enrol again with new content. |
| Scheduling | A table of due sends and a Cron Trigger every 5 minutes | No new Cloudflare product to depend on. Easy to test with a clock. A step goes out at most 5 minutes late. |
| Provider | Resend, through its HTTP API, behind the existing `MailSender` interface. One provider key per deployment, stored as a Worker secret | Resend allows marketing mail to people who signed up, has a simple API, and a free tier that fits side projects. SES can be added later behind the same interface. |
| Without a provider | Series are refused with a message that says why | Sending series through Cloudflare would risk the account. |
| Unsubscribe | Every series mail carries a `List-Unsubscribe` header (one-click and mailto) and a footer link. Unsubscribing stops that app's series for that address | Required by mailbox providers, and by law in most places. |
| Public unsubscribe page | `https://<app.hostname>/u/<token>`, opened by a second Access application on that path with a bypass policy | The app sits behind Access. Recipients are not signed in. |
| Mailto unsubscribe | `unsubscribe+<token>@<domain>`, handled by the inbound mail handler | Works even if the page is unreachable. |
| Scope of an unsubscribe | Per app and address. It does not block transactional mail | A password reset must still arrive. |
| Limits | 10 steps per series, 90 days at most between enrolment and the last step, one recipient per enrolment | Bounds storage and keeps a mistake small. |
| Provider rate limit | A step Resend refuses with a rate-limit 429 goes back to `scheduled` 15 minutes later, at most 5 times (counted in `attempts`), then fails with the rate-limit notice; the run stops after any 429. A daily or monthly quota 429 is an account problem: the step goes back unchanged and series pause with `Resend's sending quota is used up`. Only a 429 whose body names `rate_limit_exceeded` counts as the rate limit; any other 429 (no readable body, an unknown name) pauses series too, with `Resend is refusing sends (HTTP 429)`. No other failure is tried again; an uncertain outcome never is | A limit is temporary and says nothing about the mail; losing a step to it for good was too harsh. A used-up quota, or a refusal we cannot read, would use up the whole backlog in a few runs. Other refusals would fail again. |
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

Once: `crow set-secret RESEND_API_KEY` (asks for the value, stores it as a Worker secret).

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
- The 5-minute scheduled handler: selects due `scheduled` steps of `active` enrolments (at most 40 per run, so a run stays within D1's queries per invocation; changed while building from 100), claims each with one conditional update, re-checks the suppression list and the enrolment state, adds the footer and headers, sends through the series provider, records the outcome. When the last step is done the enrolment becomes `finished`. Steps of one enrolment go out in order: a step is due only when no earlier step of its enrolment is still `scheduled` or `queued`, so a run sends at most one step of each enrolment, and a step put back by a retry holds the later ones. A step more than 7 days late is `skipped` with `too late to send`; a later step still goes out on its own time. Without a provider key a run claims nothing. A send refused because of the account (no key at send time, HTTP 401 or 403, a used-up quota, a 429 that does not name the rate limit) puts the step back to `scheduled` with its `due_at` unchanged, stops the run and pauses series: the reason and time are kept in `deployment_settings` and shown on the app's Series tab as `Series are paused: <reason>. Nothing is lost; steps go out when this is fixed.` until a send works. (Changed while building: the no-key pause is set only while a scheduled step of an active enrolment exists and ends on the first run that has a key; any pause ends at the start of a run when no scheduled step of an active enrolment is left; a pause keeps its first time while its reason stays and starts again when the reason changes; time spent paused does not count toward the 7-day rule: the end of a pause stores its start and end (`series_last_blocked_at`, `series_unblocked_at`), a step due during the pause is late from its end, and a step due before it is late by the time before the pause plus the time since, so one that was more than 7 days late when the pause began is still skipped.) After an uncertain outcome the run records it and stops. A step that could not be prepared (storage, database, a defect before the provider call) goes back 15 minutes later, counted like a 429, and fails with `could not be prepared` after 5. A rate-limit 429 from the provider sends the step back to `scheduled` with `due_at` 15 minutes later, at most 5 times, then it is `failed` with the rate-limit notice. Any other definite failure marks the step `failed` and the series continues with the next step. An uncertain outcome marks it failed and uncertain and is never retried on its own.
- Footer, added by the API to HTML and text: the postal address and `Unsubscribe` linking to the public page. Headers: `List-Unsubscribe: <https://…/u/<token>>, <mailto:unsubscribe+<token>@<domain>>` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click`.
- Public routes, no sign-in: `GET /u/:token` shows a small page `Unsubscribe <address> from <app> mail?` with one button; `POST /u/:token` (also used by one-click) records the suppression, sets that address's active enrolments for the app to `unsubscribed` and their scheduled steps to `skipped`, and shows `You are unsubscribed. You will still get mail about your account.` Unknown token: the same success page (do not reveal whether a token exists). These are the only routes that skip the identity check, they accept no other input, and they are rate limited per token by being idempotent.
- Inbound: mail to `unsubscribe+<token>@<domain>` is handled the same way and not stored as mailbox mail.
- `ResendSender`: `MailSender` implementation over `https://api.resend.com/emails` with a 30 second timeout; definite versus uncertain outcomes by status code (4xx definite; 401 and 403 are account problems; a 429 is the rate limit only when its body names `rate_limit_exceeded`, a named quota or any other 429 is an account problem; 5xx and network uncertain). The key comes from the Worker secret `RESEND_API_KEY`. Without it, enrolment is refused.
- People: `GET /api/apps/:name/enrollments?cursor&state` and `GET /api/apps/:name/enrollments/:id` (viewers), `GET /api/apps/:name/suppressions`, `DELETE /api/apps/:name/suppressions/:address` (viewers; removing a suppression is logged with who did it).
- Retention: bodies of finished, cancelled or unsubscribed enrolments are deleted after 30 days, like transactional bodies.

### CLI
- Plan and deploy learn `SetAppSeries` and the series provider.
- `crow set-secret <NAME>`: only `RESEND_API_KEY` is accepted for now; reads the value from a hidden prompt (or stdin when piped) and runs `wrangler secret put` against the deployed Worker. Never echoes or stores it.
- Deploy creates a second Access application for `<app.hostname>/u/*` with a bypass policy when any app has `series`. When none has, it keeps the application while mail already sent links to it (30 days after the last enrolment ended, or until the last step still to go out is due), shown as `~ keep the unsubscribe page open until <date> (mail already sent links to it)`, and removes it after that. Shown in the plan as `+ open the unsubscribe page at mail.acme.dev/u/ to everyone`. The bypass goes only on an application that covers exactly `<app.hostname>/u/*` (its domain, and its destinations and self-hosted domains when it has them), checked when it is created and again on every deploy; an open page whose application covers more loses its bypass, shown as `- remove the open-to-everyone rule of the unsubscribe page at <hostname>/u/ (its application covers <what>)`, and deploy fails with `The unsubscribe page application covered more than /u/. Its open-to-everyone rule was removed. Run deploy again to recreate it.`
- If an app has `series` and the secret is not set, deploy finishes and warns: `Series for shop will not send until you run bunx couriercrow set-secret RESEND_API_KEY.`

### Client
- `mail.enroll({ key, series, steps, to })`, `mail.cancelEnrollment(key)`, `mail.getEnrollment(key)`. Steps take `template` or `html` and `text`, rendered at call time.

### Web
- App page gets tabs: `Sent` (slice 2 log), `Series`, `Unsubscribed`.
- `Series`: enrolments with recipient, series name, state, next step time. Details show each step with its time, state and stored content.
- `Unsubscribed`: addresses with date, and `Allow again` behind a confirmation `Only do this if the person asked to get these mails again.`

### Error messages

| Situation | Message |
|---|---|
| No provider configured | `Series need a mail provider that allows them. Add series: { provider: 'resend' } to mail.config.ts, deploy, and run bunx couriercrow set-secret RESEND_API_KEY.` |
| Secret missing at enrol time | `Series are not set up yet: RESEND_API_KEY is missing. Run bunx couriercrow set-secret RESEND_API_KEY.` |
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

## Changes made while building

- The series provider is a deployment setting (`SetSeriesProvider`, the `deployment_settings` table), and the Worker gets `APP_HOSTNAME` for the unsubscribe links: the API needs both outside a request.
- The client answers `state: 'unknown'` when Courier Crow does not answer: enrolling again with the same key is safe, so it does not throw.
- Without a key a run claims nothing, and a send refused for the account (no key, 401, 403) puts the step back unchanged, stops the run and pauses series with a notice: a missing or bad key used up the whole backlog.
- An uncertain outcome stops the run: the provider may be down.
- A step that could not be prepared (storage, database, a defect before the provider call) goes back 15 minutes later, at most 5 times, then fails with `could not be prepared`, and the run goes on: one failing step stopped the batch and was shown as "may have been sent".
- A run claims no new step 4 minutes after it started: a hanging provider kept a run going past the Cron Trigger's limit.
- The enrolment and the suppression list are checked again just before the provider call: only the send itself is in the race with a cancel or an unsubscribe.
- The footer goes after the app's content, read with `HTMLRewriter`, with whatever the app left open closed first: an unclosed comment or `<style>` could hide it.
- The unsubscribe page stays open while mail already sent links to it, and the plan says until when: closing it at once broke links in sent mail.
- At most one step of an enrolment per run, and a step more than 7 days late is skipped with `too late to send`: after an outage a week-old welcome does more harm than good.
- An empty subject is refused at enrolment (`Step <n> needs a subject.`), also after control characters are removed.
- The Resend request uses `redirect: 'manual'`: the key must never follow a redirect.
- An enrolment for a suppressed address stores no bodies.
- The daily run removes step rows and stored bodies that belong to no enrolment after 24 hours, and finishes active enrolments with no step left, each bounded per run: a request that died before its commit point left them.
- The unsubscribe pages send `X-Frame-Options: DENY`.
- After an `app.hostname` change, the old hostname's unsubscribe application is removed, shown in the plan.
- The run and a reader use the same 5-minute boundary for a stuck step.
- An enrolment request larger than twice the step limits plus 64 KB is refused before it is parsed, with `This enrolment is too large. Keep each step's HTML and text under 500 KB.`
- A used-up Resend quota is an account problem: the step goes back unchanged and series pause, instead of a counted retry that used up the backlog in six runs.
- A 429 that does not name the rate limit (no readable body, an unknown name) pauses series with `Resend is refusing sends (HTTP 429)` instead of a counted retry: nothing is spent on a refusal we cannot read.
- The no-key pause is set only while a step is waiting, and ends on the first run with a key: the notice showed when there was nothing to send, and stayed after the key was set.
- A pause ends at the start of a run when no scheduled step of an active enrolment is left: the notice stayed after the last waiting step was cancelled or skipped.
- A pause starts its time again when its reason changes: the notice showed the time of an earlier, different problem.
- Time spent paused does not count toward the 7-day rule, but a step that was already more than 7 days late when the pause began is still skipped: the end of a pause stores its start as well. (The ruling said to measure from `max(due_at, unblocked_at)` only for a step due inside the pause; a step due just before the pause, such as the one that caused it, is measured without the paused time instead, so it is not skipped for lateness the pause caused.)
- A step goes back to `scheduled` only while its enrolment is active; otherwise it is skipped: a cancel during a blocked send left it scheduled.
- A failed claim or a failed record does not stop the run; a step the provider never saw goes back as it was.
- The bypass goes only on an application whose domain, destinations and self-hosted domains are exactly `<hostname>/u/*`, checked when it is created and on every deploy; an open page that covers more loses its bypass and deploy fails: the bypass opens whatever the application covers.
- An application removed between plan and deploy gives `The unsubscribe page application was removed in Cloudflare while deploying. Run deploy again.`
- The Access application update leaves out the SCIM, OAuth and MFA settings: they hold secrets or a shape a read does not give back.
- `findSeriesApp` reads the stored `from` leniently, like every stored address.
- `DomainName` allows labels of at most 63 characters and 253 in all, and the address pattern refuses bidirectional and soft-hyphen characters.
- The README says that Resend's test mode answers 403 for other recipients, which pauses series, and that unsubscribe links in sent mail stop working after an `app.hostname` change.
