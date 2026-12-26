# Delivery Problems Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show on a sent message, and in the app log, when a recipient did not get the mail or marked it as spam, and stop telling people to retry a blocked address.

**Architecture:** Cloudflare publishes delivery events to a queue. The existing Worker gets a `queue` handler that stores problems per provider message id and recipient; reads join them to messages. `crow deploy` creates the queue, connects the Worker and subscribes each domain through Cloudflare's REST API, after the Worker is deployed.

**Tech Stack:** Bun, TypeScript, Effect 4, Cloudflare Workers, D1, Queues, React.

**Spec:** `docs/superpowers/specs/2026-12-26-delivery-problems-design.md`

## Global Constraints

- Follow `AGENTS.md`: simple language, whole-word names, no CONSTANT_CASE, alphabetical order, single quotes, no semicolons, always braces. Prefer `toEqual` on whole objects. API tests use the in-memory SQLite and assert stored rows.
- `0001_initial.sql` is released and never changes. `0002_delivery_problems.sql` only adds.
- All texts people read come word for word from the spec's tables.
- Never log an address or a subject.
- Nothing about delivery problems may stop a deploy.
- No new dependencies.
- Series mail is out of scope.
- Before each commit: `bun run check` and `bun run lint` exit 0. Run them at the same time as the task's tests.

## Review Focus

1. The same event twice, or an older event after a newer one: one row, the newer kind stays, and a thread a person has read stays read. (Task 2)
2. An event with fields missing, or a body that is not an object: skipped and acknowledged, the rest of the batch is still stored. (Task 3)
3. An address in other letter case than the message has: one row, shown on the message. (Tasks 2 and 4)
4. A mail to several people where one bounces: the message says which one, and not that nobody got it. (Task 5)
5. A token without the queue permission on an account that works today: `plan` still says nothing has to change, and `deploy` finishes. (Task 7)

## Files

| File | Responsibility |
|---|---|
| `apps/api/migrations/0002_delivery_problems.sql` (new) | Table and two indexes |
| `apps/api/src/database/delivery-problem-queries.ts` (new) | Store, read and sweep problems |
| `apps/api/src/delivery/read-event.ts` (new) | One queue message body to a problem |
| `apps/api/src/delivery/handle-delivery-events.ts` (new) | One batch: store, acknowledge, retry |
| `apps/api/src/delivery/delivery-problem.ts` (new) | The API schema of a problem |
| `apps/web/src/delivery/delivery-problems.tsx` (new) | The texts and the amber box, for both views |
| `packages/cli/src/cloudflare/cloudflare-live-queues.ts` (new) | The REST calls |

Everything else is a change to an existing file, named in its task.

---

### Task 1: The notice for a blocked address

**Files:**
- Modify: `apps/api/src/sending/mail-sender.ts` (`classify`), `apps/api/src/sending/failure-notice.ts`
- Test: `apps/api/src/sending/mail-sender.test.ts`, `apps/api/src/reading/reading-handlers.test.ts`, `apps/api/src/transactional/transactional-handlers.test.ts`

**Interfaces:**
- Produces: `export const blockedAddressReason = 'an address is blocked by Cloudflare'` in `mail-sender.ts`, next to `dailyLimitReason`.

- [ ] **Step 1: Write the failing tests.** In `mail-sender.test.ts`: a binding that throws an error with code `E_RECIPIENT_SUPPRESSED` fails with `new SendFailed({ reason: 'an address is blocked by Cloudflare' })`. In `reading-handlers.test.ts`, add two cases to "a failed message in a thread carries the same notice as the send answer". Its loop always sends to one address, so give a case an optional `to`:

```ts
{
  isUncertain: false,
  notice:
    'The message to sam@lee.co was not sent. Cloudflare blocks an address for a while after mail to it bounced or was marked as spam. Check the address. Retry works only after the block ends.',
  reason: 'an address is blocked by Cloudflare'
},
{
  isUncertain: false,
  notice:
    'The message to sam@lee.co and 1 more was not sent. One blocked address stops the message for everyone. Cloudflare blocks an address for a while after mail to it bounced or was marked as spam. Check the address. Retry works only after the block ends.',
  reason: 'an address is blocked by Cloudflare',
  to: ['sam@lee.co', 'kim@lee.co']
}
```

In `transactional-handlers.test.ts`: a send that fails with that reason answers a `notice` that ends with `Check the address. Sending again with the same idempotencyKey works only after the block ends.`

- [ ] **Step 2: Run them.** `cd apps/api && bun test src/sending src/reading src/transactional`. Expected: the new cases fail, the rest pass.
- [ ] **Step 3: Implement.** `classify` returns the reason for that code. `failureNotice` handles it before the general text; `advice` gets a `blocked` entry for `app` and `person`.
- [ ] **Step 4: Run them again.** Expected: PASS.
- [ ] **Step 5: Commit.** `fix(api): explain a send refused because the address is blocked`

---

### Task 2: Storing problems

**Files:**
- Create: `apps/api/migrations/0002_delivery_problems.sql`, `apps/api/src/database/delivery-problem-queries.ts`
- Modify: `apps/api/src/database/schema.snapshot.sql` (generated), `apps/api/src/database/directory-repository.ts` (`purgeChunk`), the comment on statements in `apps/api/src/administration/purge-mailbox.ts` if the count changes
- Test: `apps/api/src/database/delivery-problem-queries.test.ts`, `apps/api/src/administration/purge-mailbox.test.ts`

**Interfaces:**
- Produces:

```ts
export type DeliveryProblemKind = 'blocked' | 'bounced' | 'complained' | 'failed'

export interface DeliveryProblem {
  detail: string | null
  isPermanent: boolean
  kind: DeliveryProblemKind
  occurredAt: string
  recipient: EmailAddress
}

export class DeliveryProblemQueries // a Context.Service with `layer`, like TransactionalQueries
  // Ordered by recipient. No ids: no query.
  findByProviderIds: (ids: readonly string[]) =>
    Effect<ReadonlyMap<string, readonly DeliveryProblem[]>, DatabaseTimeout | SqlError>
  record: (problem: DeliveryProblem & { providerMessageId: string }) =>
    Effect<void, DatabaseTimeout | SqlError>
  // Rows without a message, with occurred_at at or before the time. At most `limit`. The number removed.
  removeUnmatched: (occurredBefore: string, limit: number) =>
    Effect<number, DatabaseTimeout | SqlError>
```

- [ ] **Step 1: Write the migration.** The table exactly as in the spec, then `CREATE INDEX messages_by_provider_id ON messages (provider_message_id) WHERE provider_message_id IS NOT NULL` and `transactional_messages_by_provider_id` in the same way, split by `-- statement-breakpoint`. Run `bun run schema:snapshot` in `apps/api`. Do not add the file to `releasedMigrations` yet: that happens when it is released.
- [ ] **Step 2: Write the failing tests** against `TestDatabase`, asserting whole rows of `delivery_problems` and `threads`:
  - `stores one row for the same event twice`
  - `keeps the later problem when an older event comes after it`: complained at 10:00, then bounced at 09:00, leaves `complained`.
  - `stores the recipient in lower case`: `Anna@Example.com` is stored as `anna@example.com`.
  - `cuts the detail at 500 characters and removes control characters`
  - `marks the thread unread and takes it out of the archive`
  - `leaves a thread that was read again alone when the same event comes twice`
  - `stores a problem that has no message yet, and marks no thread`
  - `removes rows without a message after a day, and keeps those of a mailbox message and of an app message`
  - In `purge-mailbox.test.ts`: `purge removes the delivery problems of the mailbox's mail and no others`.
- [ ] **Step 3: Run them.** `bun test src/database src/administration`. Expected: the new ones fail.
- [ ] **Step 4: Implement.** `record` is one upsert, then one update of the thread:

```sql
INSERT INTO delivery_problems (...) VALUES (...)
ON CONFLICT (provider_message_id, recipient) DO UPDATE SET
  detail = excluded.detail, is_permanent = excluded.is_permanent,
  kind = excluded.kind, occurred_at = excluded.occurred_at
WHERE excluded.occurred_at >= delivery_problems.occurred_at
```

  Read the row first. Update the thread only when there was no row, or when the new kind differs and is not older. Update the thread before the upsert: when the second statement fails, the retry then does both again. In `purgeChunk`, let the delete of messages return `provider_message_id` too, and delete those problems with one `json_each` value, only when messages were deleted. That keeps a chunk at 6 statements at most.
- [ ] **Step 5: Run them again,** and `bun test src/database/migrations.test.ts`. Expected: PASS.
- [ ] **Step 6: Commit.** `feat(api): store the delivery problems of sent mail`

---

### Task 3: Reading the events

**Files:**
- Create: `apps/api/src/delivery/read-event.ts`, `apps/api/src/delivery/handle-delivery-events.ts`
- Modify: `apps/api/src/worker.ts`, `apps/api/src/worker.test.ts`
- Test: `apps/api/src/delivery/read-event.test.ts`, `apps/api/src/worker.test.ts`

**Interfaces:**
- Consumes: `DeliveryProblemQueries`, `DeliveryProblem` (Task 2).
- Produces:

```ts
export type DeliveryEvent =
  | { _tag: 'Ignored' }
  | { _tag: 'Problem'; problem: DeliveryProblem & { providerMessageId: string } }
  | { _tag: 'Unreadable'; type: string }

export function readDeliveryEvent(body: unknown): DeliveryEvent

// The parts of Cloudflare's MessageBatch that are used.
export interface DeliveryBatch {
  messages: readonly { ack: () => void; body: unknown; retry: () => void }[]
}

export function handleDeliveryEvents(
  batch: DeliveryBatch,
  runtime: DeliveryRuntime // runPromise for DeliveryProblemQueries, in the manner of MailRuntime
): Promise<void>
```

- [ ] **Step 1: Write the failing tests** in `read-event.test.ts`. Base them on this bounced event from Cloudflare's docs, with the message id in the form the real account gave:

```ts
const bounced = {
  metadata: { eventTimestamp: '2026-12-26T15:02:07.935Z' },
  payload: {
    bounce: { classification: 'permanent_failure', reason: '550 5.1.1 User unknown', type: 'hard' },
    delivery: { smtpResponse: '550 5.1.1 User unknown', status: 'bounced' },
    messageId: '<mZSZ@acme.dev>',
    recipient: 'anna@example.com'
  },
  type: 'cf.email.sending.message.bounced'
}

expect(readDeliveryEvent(bounced)).toEqual({
  _tag: 'Problem',
  problem: {
    detail: '550 5.1.1 User unknown',
    isPermanent: true,
    kind: 'bounced',
    occurredAt: '2026-12-26T15:02:07.935Z',
    providerMessageId: '<mZSZ@acme.dev>',
    recipient: 'anna@example.com'
  }
})
```

  And, each with its whole result:
  - bounced with only the four required fields: `detail: null`, `isPermanent: false`
  - complained: `complained`
  - failed with `failure.reason` `delivery_failed`: `failed`, detail `delivery_failed`
  - rejected with reason `suppressed`: `blocked`. Rejected with any other reason, or none: `failed`
  - a message id without angle brackets gets them (`withBrackets`)
  - `cf.email.sending.message.delivered`, `cf.email.sending.message.deferred` and `cf.r2.bucket.created`: `Ignored`
  - `null`, `'text'`, `{}`, and the bounced event without `recipient`: `Unreadable`, with the event's type, or `unknown` when it has none

- [ ] **Step 2: Write the failing tests** in `worker.test.ts`: a batch of one unreadable and one bounced message acknowledges both, stores one row, and logs `A delivery event could not be read and was skipped.` without an address. With a database that fails, `retry` is called for the bounced message, `ack` is not, and the log says `A delivery event could not be stored. It will be tried again.` When the runtime cannot be built, the handler rejects, so Cloudflare retries the batch.
- [ ] **Step 3: Run them.** `bun test src/delivery src/worker.test.ts`. Expected: FAIL.
- [ ] **Step 4: Implement.** Decode with Effect Schema, everything but the four fields optional. `createWorker` returns `queue(batch, environment)`, which uses `useMailRuntime`. Add `DeliveryProblemQueries` to `MailServices` and to the `mail` and `maintenance` layers in `productionLayers` and the tests. Add a daily job `remove delivery problems without a message` that calls `removeUnmatched` with now minus 24 hours and a limit of 500, and logs `Removed <n> delivery problems without a message.`
- [ ] **Step 5: Run them again.** Expected: PASS.
- [ ] **Step 6: Commit.** `feat(api): read bounces and complaints from Cloudflare's delivery events`

---

### Task 4: Problems in the API

**Files:**
- Create: `apps/api/src/delivery/delivery-problem.ts`
- Modify: `apps/api/src/reading/reading-api.ts`, `reading-handlers.ts`; `apps/api/src/database/types.ts` and `thread-repository.ts` (`StoredMessage.providerMessageId: string | null`, selected in `findThread`); `apps/api/src/transactional/transactional-api.ts`, `app-log-api.ts`, `app-log-handlers.ts`, `transactional-handlers.ts`, `transactional-message.ts`; `apps/api/src/database/transactional-queries.ts`; the `web` layer in `worker.ts` and the test layers; `packages/client/src/mail-client.ts`
- Test: `reading-handlers.test.ts`, `app-log-handlers.test.ts`, `transactional-handlers.test.ts`

**Interfaces:**
- Consumes: `DeliveryProblemQueries.findByProviderIds` (Task 2).
- Produces: `deliveryProblems: DeliveryProblem[]` on the reading `Message`, on `TransactionalMessage` and on the client's `StoredMessage`; `deliveryProblemKind: DeliveryProblemKind | null` on the app log's list entries. `toMessageResponse(row, deliveryProblems)`. The client exports `DeliveryProblem`.

- [ ] **Step 1: Write the failing tests.**
  - A thread whose sent message went to two people, one of them bounced, gives one problem with exactly `{ detail, isPermanent, kind, occurredAt, recipient }`. All other messages give `[]`.
  - `providerMessageId` is not in the answer.
  - A person without access to the mailbox still gets 403 and no problem.
  - `appMessage` and the app's own `getMessage` give the problem. The list gives `deliveryProblemKind: 'bounced'`.
  - `state=failed` lists failed and bounced messages, not one that was only `complained`.
- [ ] **Step 2: Run them.** `bun test src/reading src/transactional`. Expected: FAIL.
- [ ] **Step 3: Implement.** One extra query per thread or message, none when nothing was sent. The log list reads the kind in its own statement with a subquery on `provider_message_id`, and the `failed` filter adds `OR EXISTS` a problem whose kind is not `complained`.
- [ ] **Step 4: Run all API and client tests.** `bun test` in `apps/api` and in `packages/client`, at the same time. Expected: PASS. Existing whole-object expectations get `deliveryProblems: []`.
- [ ] **Step 5: Commit.** `feat(api): return delivery problems with sent mail`

---

### Task 5: Showing them

**Files:**
- Create: `apps/web/src/delivery/delivery-problems.tsx`
- Modify: `apps/web/src/api/types.ts`; `apps/web/src/threads/message-card.tsx`, `thread-view.tsx` (the confirmation), `test-fixtures.ts`; `apps/web/src/apps/app-state.ts`, `app-log.tsx`, `app-message-view.tsx`
- Test: `apps/web/src/threads/mail-notices.test.tsx`, `apps/web/src/apps/app-log.test.tsx`, `app-message-view.test.tsx`; the confirmation text in `thread-view.test.tsx` and `compose-form.test.tsx`

**Interfaces:**
- Consumes: the API fields of Task 4.
- Produces:

```ts
export function deliveryProblemText(problem: DeliveryProblem): string
export function sentLabel(
  problems: readonly { kind: DeliveryProblemKind }[]
): 'Marked as spam' | 'Not delivered' | 'Sent'
export function DeliveryProblems(props: { problems: readonly DeliveryProblem[] }): ReactNode // null when empty
```

- [ ] **Step 1: Write the failing tests.**
  - `deliveryProblemText` gives the five texts of the spec's table, one case each.
  - A sent message to two people, one bounced: a `note` with that person's line and `550 5.1.1 User unknown`, without the other address, and the label `Not delivered`.
  - Only complained: the label is `Marked as spam`. Complained and bounced: `Not delivered`. None: `Sent` and no note.
  - A detail of `<b>x</b>` shows as that text.
  - The app log shows the same labels, and an opened app message shows the same note.
- [ ] **Step 2: Run them.** `cd apps/web && bun test src/threads src/apps`. Expected: FAIL.
- [ ] **Step 3: Implement.** The box uses the classes of the sender warning in `message-card.tsx` and stands above the text. The label's `title` stays `Accepted by Cloudflare for delivery` for `Sent` only. `appStateLabel` uses `sentLabel`; both problem labels get the amber tone. Long details wrap (`wrap-anywhere`).
- [ ] **Step 4: Run all web tests.** Expected: PASS.
- [ ] **Step 5: Look at it** at 375 and 1280 pixels, light and dark, with a 500 character detail and five recipients, using the demo (`bun run demo` in `apps/api`). Add one bounced message to the demo's data.
- [ ] **Step 6: Commit.** `feat(web): show when sent mail was not delivered`

---

### Task 6: The Cloudflare calls and the permission

**Files:**
- Create: `packages/cli/src/cloudflare/cloudflare-live-queues.ts`
- Modify: `cloudflare-client.ts`, `cloudflare-client.fake.ts`, `cloudflare-live.ts`, `cloudflare-live-checks.ts` (`probePath`), `packages/cli/src/permissions.ts`, `doctor.ts`
- Test: `cloudflare-live-writes.test.ts`, `cloudflare-live-checks.test.ts`, `permissions.test.ts`, `doctor.test.ts`

**Interfaces:**
- Produces, on `CloudflareShape`:

```ts
connectDeliveryQueue: (queue: string) => Effect.Effect<void, CloudflareError>
createQueue: (name: string) => Effect.Effect<string, CloudflareError> // its id
deleteDeliverySubscription: (subscription: string) => Effect.Effect<void, CloudflareError>
// Only the subscriptions that send to this queue.
deliverySubscriptions: (queue: string) => Effect.Effect<
  readonly { domain: string; id: string }[], CloudflareError>
findQueue: (name: string) => Effect.Effect<
  Option.Option<{ id: string; reader: 'none' | 'other' | 'ours' }>, CloudflareError>
subscribeDelivery: (zone: Zone, queue: string) => Effect.Effect<void, CloudflareError>
```

  And the fake's option `deliveryQueue?: 'connected' | 'foreign' | 'missing' | 'unread'`, `connected` with every onboarded domain subscribed when not given, so existing tests keep their meaning. `Permission` gets `isOptional: boolean`.

These calls were tried on a real account on 2026-12-26, under `/accounts/<account>`:

| Call | Request and answer |
|---|---|
| `GET /queues?name=<name>` | Compare the name exactly. `queue_id`, `queue_name`, `consumers[]` with `type` `worker` or `http_pull` and, for a Worker, `script` |
| `POST /queues` | `{ "queue_name": "courier-crow" }`. A taken name fails with code 11009 |
| `POST /queues/<id>/consumers` | `{ "type": "worker", "script_name": "courier-crow", "settings": { "batch_size": 10, "max_retries": 10, "max_wait_time_ms": 5000, "retry_delay": 300 } }`. A queue that has a consumer fails with code 11004 |
| `GET /event_subscriptions/subscriptions` | All pages. `id`, `source.type`, `source.domain`, `destination.queue_id` |
| `POST /event_subscriptions/subscriptions` | `{ "name": "courier-crow <domain>", "enabled": true, "source": { "type": "email.sending", "zone_id": "...", "domain": "..." }, "destination": { "type": "queues.queue", "queue_id": "..." }, "events": ["message.bounced", "message.complained", "message.failed", "message.rejected"] }` |
| `DELETE /event_subscriptions/subscriptions/<id>` | |

- [ ] **Step 1: Write the failing tests,** in the style of the ones there: each call's method, path and body; `findQueue` gives none when only a queue with a longer name matches; `reader` is `ours` for script `courier-crow`, `other` for another script or `http_pull`; `deliverySubscriptions` leaves out other sources and other queues. In `doctor.test.ts`: with the area `queues` forbidden, the check is a `warn` that says `Account > Queues > Edit is missing. Bounces will not be shown. Edit the token under My Profile > API Tokens and add it.`, and no check fails.
- [ ] **Step 2: Run them.** `cd packages/cli && bun test src/cloudflare src/permissions.test.ts src/doctor.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** The permission is `{ area: 'queues', isOptional: true, name: 'Account > Queues > Edit', scope: 'account', templateKey: undefined }`, so it is in the list of steps for `init`. Its probe reads `/queues` with `per_page=1`. Only the forbidden answer differs for an optional permission. The counting words in `permissions.ts` ("all ten") and any README text a test compares follow from the list.
- [ ] **Step 4: Run them again.** Expected: PASS.
- [ ] **Step 5: Commit.** `feat(cli): manage the queue for delivery problems`

---

### Task 7: Plan and deploy

**Files:**
- Modify: `packages/cli/src/cloudflare/cloudflare-state.ts`, `plan.ts`, `render.ts`, `deploy.ts`
- Test: `plan.test.ts`, `render.test.ts`, `deploy.test.ts`

**Interfaces:**
- Consumes: the calls and the fake option of Task 6.
- Produces, in `CloudflareChange`:

```ts
| { _tag: 'ConnectDeliveryQueue' } // creates the queue when needed, then connects the Worker
| { _tag: 'SubscribeDelivery'; domain: DomainName }
| { _tag: 'UnsubscribeDelivery'; domain: string; subscriptionId: string }
```

  They come last in `plan.cloudflare`, in that order. `DeployPlan` gets `deliveryProblemsNote?: string`, a note and not a change, so `isEmpty` ignores it.

- [ ] **Step 1: Write the failing tests** for the plan:
  - queue `missing`: `ConnectDeliveryQueue`, and `SubscribeDelivery` for every domain of the config that is onboarded or gets `OnboardSending` in this plan. `unread`: the same `ConnectDeliveryQueue`, and only the subscriptions that are missing.
  - `connected`: none of them.
  - a domain that left the config: `UnsubscribeDelivery`.
  - `findQueue` forbidden, failing otherwise, or `foreign`: no change, and `deliveryProblemsNote` with the spec's text for that case. With an app that is up to date, the plan is empty.
  - the rendered lines are `+ read delivery problems from a queue`, `+ report delivery problems` under the domain, `- stop reporting delivery problems for <domain>`, and `! <note>` on the last line.
- [ ] **Step 2: Write the failing tests** for deploy, on the order of calls and on `warnings`:
  - a first deploy: `wrangler deploy`, then `createQueue`, `connectDeliveryQueue`, `subscribeDelivery`. It prints `Delivery problems for acme.dev are reported from now on. It can take about 10 minutes before the first ones show.`
  - `createQueue`, `connectDeliveryQueue`, `subscribeDelivery` and `deleteDeliverySubscription` failing, one test each: the deploy finishes with exactly one warning, the spec's text, and `subscribeDelivery` is not called when the queue is not connected. `createQueue` forbidden gives the permission text.
  - sending that could not be onboarded: no subscription for that domain, and only the warning about sending.
  - a token that may not use queues and an up-to-date app: `deploy` without `--yes` and without a terminal ends as today, with nothing changed.
- [ ] **Step 3: Run them.** `bun test src/plan.test.ts src/render.test.ts src/deploy.test.ts`. Expected: FAIL.
- [ ] **Step 4: Implement.** In `deploy.ts`, `ConnectDeliveryQueue` looks the queue up again before creating it, and keeps its id for the subscriptions that follow; when only subscriptions are planned, the id is looked up once. A subscription that is gone already is not an error (`skipGone`).
- [ ] **Step 5: Run all CLI tests.** Expected: PASS.
- [ ] **Step 6: Commit.** `feat(cli): set up delivery problems on deploy`

---

### Task 8: Docs, and a check on the real account

**Files:**
- Modify: `docs/using-the-app.md:52`, `docs/sending-from-apps.md:82`, `docs/troubleshooting.md:42`, `README.md:196` and its token steps, `docs/superpowers/specs/2026-11-23-mailbox-design.md` (lines 49, 165, 324, 377, 397)

- [ ] **Step 1: Change the docs.** Say what the labels mean, that a bounce makes the conversation unread, that mail sent before this update shows nothing, and that a new domain takes about 10 minutes. Troubleshooting gets an entry "Bounces are not shown" with the queue permission. The gap for series mail stays.
- [ ] **Step 2: Run everything.** `bun run check`, `bun run lint`, `bun run test` and `bun run build` exit 0. Then `bun run pack:check`, which needs the build.
- [ ] **Step 3: Commit.** `docs: describe delivery problems`
- [ ] **Step 4: Check on the real account. Ask the owner first:** it deploys to their live app and causes one real bounce. Deploy the build, wait 10 minutes, then:
  - Mail a Gmail address that does not exist. Within a minute the message says `Not delivered`, and its thread is unread.
  - Mail it again. The blocked notice shows.
  - Mail it together with the owner's address. When Cloudflare refuses the whole mail, the sentence about one blocked address is right. When it does not, remove the sentence and its test case.
  - Compare the stored row with the event Cloudflare sent, and correct the fixtures of Task 3 if the real event has another form.
  - Run `crow plan`. It says nothing has to change.
- [ ] **Step 5: Check the permission** with a token that has only the nine documented permissions, which the owner creates. When it can create the queue, remove the tenth permission of Task 6 again, with its doctor check.
- [ ] **Step 6: Commit** what steps 4 and 5 changed.
