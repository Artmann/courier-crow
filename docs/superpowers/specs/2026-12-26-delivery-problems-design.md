# Delivery problems: bounces, spam complaints and blocked addresses

## Context

"Sent" means Cloudflare accepted the mail. When the recipient's server then turns it down, nobody is told: the message still says Sent. After a bounce or a complaint, Cloudflare also blocks the address for a while. A send to it is refused, and the app says "Open it and choose Retry", which cannot work while the block lasts.

Cloudflare publishes delivery events to a queue. This design reads them and shows the problems where people already look.

## What the test showed (2026-12-26, real account)

A temporary Worker, queue and subscription on tinyplates.dev.

| Question | Answer |
|---|---|
| Does the event carry the id `send()` gave? | Yes, the same text, angle brackets included. The docs' sample ids look different. |
| Are events limited to verified destination addresses, as the docs say? | No. The account has none, and the event came. |
| How fast? | About 2 seconds after the send. |
| Does a new subscription work at once? | No. Two mails sent 20 seconds after it was made gave no events, ever. One sent 10 minutes after did. |
| What does REST need? | The subscription's source is `{ "type": "email.sending", "zone_id": "...", "domain": "..." }`. Creating and deleting one through REST works. Event names are short: `message.bounced`. |
| Can the Worker be connected to the queue without its config? | Yes, `POST /queues/<id>/consumers`. The connection stays when wrangler deploys the Worker again with a config that does not name the queue. |
| Are all documented fields there? | No. A delivered event had no SMTP fields. |

Not seen yet: a real bounced, complained, failed or rejected event, and the events of a mail with several recipients. The reader below therefore needs as few fields as it can.

## Approaches

| Approach | Trade-off |
|---|---|
| **A queue the existing Worker reads (chosen)** | Seconds, no token in the Worker. Deploy has to set up a queue and one subscription per domain. |
| Poll Cloudflare's analytics every 5 minutes | No queue. Slower, kept for 31 days only, and the Worker would hold an API token. |

The owner chose the queue on 2026-12-26.

## Decisions

The owner approved: the queue, one result per recipient, a notice on the message and in the app log, better words for blocked addresses, deploy that warns instead of stopping, and series mail left out. The rest are my calls.

| Topic | Decision | Why |
|---|---|---|
| Name | A **delivery problem**: `blocked`, `bounced`, `complained` or `failed` | Delivered and deferred mail is not a problem and is not stored. |
| Events subscribed to | `message.bounced`, `message.complained`, `message.failed`, `message.rejected` | A delivered event for every mail would only cost queue operations. |
| Message state | Stays `sent` | A mail to five people can fail for one. `failed` means "not sent, Retry is safe". |
| Matching | Stored under the provider's message id, matched when read | An event can arrive before the send is saved. Nothing needs to wait or retry. |
| Repeats and order | One row per message id and recipient. A later event replaces an earlier one | The same event twice changes nothing. |
| Noticing it | The thread becomes unread and leaves the archive | This is what a failed send and new mail do. No new view. |
| App log | The same labels as on a message: `Not delivered` or `Marked as spam`. The Failed filter includes the first, not the second | Failed answers "which mail did not arrive". Mail marked as spam did arrive. |
| Events of other mail | The subscription covers the whole domain, so mail other programs send from it shows up too. Rows without a message are deleted after a day by the daily run | They are not ours to keep. |
| Lost events | Tried 10 times, 5 minutes apart, then dropped. No dead letter queue | Nobody would read it. The message then says Sent, as today. |

## Goals, non-goals, anti-goals

**Goals**
- A person sees which recipient did not get a mail, and why.
- A viewer sees the same for mail an app sent.
- Nobody is told to retry a send that is blocked.

**Non-goals**
- Series mail. It goes through Resend and needs Resend's webhooks.
- A "Delivered" label, or deferred mail.
- Problems with mail sent before this is deployed.
- Unblocking an address, or keeping our own block list.
- Telling the app that sent the mail through a webhook.

**Anti-goals**
- A deploy that stops because delivery problems could not be set up.
- A message shown to someone who cannot read it already.
- Addresses or subjects in the logs.

## What people see

An opened message, above its text, in the amber box the sender warning uses (`role="note"`), one line per recipient:

```
Not delivered to anna@example.com. The address may not exist or its server refused the mail.
  550 5.1.1 User unknown
```

| Problem | Text |
|---|---|
| `bounced`, hard | `Not delivered to <address>. The address may not exist or its server refused the mail.` |
| `bounced`, soft or unknown | `Not delivered to <address>. Its server did not take the mail after several tries.` |
| `complained` | `<address> marked this message as spam. Cloudflare now blocks mail to this address.` |
| `blocked` | `Not delivered to <address>. Cloudflare blocks mail to this address because earlier mail to it bounced or was marked as spam.` |
| `failed` | `Not delivered to <address>. Cloudflare could not deliver the mail.` |

The server's own words follow on a second line when there are any, as plain text.

The Sent label becomes `Not delivered` when any recipient has a problem other than `complained`, and `Marked as spam` when that is the only kind. The confirmation after Send becomes `Sent. Cloudflare accepted it for delivery. If it bounces, this conversation becomes unread and says so.`

A send refused because the address is blocked has its own notice:

- Person: `The message to <recipients> was not sent. Cloudflare blocks an address for a while after mail to it bounced or was marked as spam. Check the address. Retry works only after the block ends.`
- App: `The message to <recipients> was not sent. Cloudflare blocks an address for a while after mail to it bounced or was marked as spam. Check the address. Sending again with the same idempotencyKey works only after the block ends.`

When the message has several recipients, both notices add after the first sentence: `One blocked address stops the message for everyone.` Cloudflare's setting to drop blocked recipients is off by default, and it is off on the test domain, so the whole send is refused. The build checks this with one real send. If Cloudflare instead sends to the others and reports the blocked one, the event above covers it and this sentence goes.

The Retry button stays, because some blocks end after 24 hours or 7 days.

## Storing

A new migration, `0002_delivery_problems.sql`. It only adds, so the running Worker is not affected.

```sql
CREATE TABLE delivery_problems (
  provider_message_id TEXT NOT NULL,
  -- Lower case.
  recipient TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('blocked', 'bounced', 'complained', 'failed')),
  is_permanent INTEGER NOT NULL DEFAULT 0,
  -- What the recipient's server answered, at most 500 characters.
  detail TEXT,
  occurred_at TEXT NOT NULL,
  PRIMARY KEY (provider_message_id, recipient)
);
```

Plus an index on `provider_message_id` in `messages` and in `transactional_messages`, for the daily run and for marking a thread unread.

- `is_permanent` is 1 when `bounce.type` is `hard`.
- An event replaces the row only when its `occurred_at` is the same or later.
- Purge deletes a chunk's rows together with its messages, in the same call, and stays within its limit of statements per call. The daily run is not enough: purge promises the mail is gone.

## Reading the events

The Worker gets a `queue` handler next to `fetch`, `email` and `scheduled`. It uses the mail runtime. For each message in the batch:

1. Read `type`, `payload.messageId`, `payload.recipient` and `metadata.eventTimestamp`. Everything else is optional. `detail` is the first of `delivery.smtpResponse`, `bounce.reason`, `rejection.detail` and `failure.reason`.
2. Choose the kind. `message.bounced` is `bounced`, `message.complained` is `complained` and `message.failed` is `failed`. `message.rejected` is `blocked` only when `rejection.reason` is `suppressed`; any other reason is `failed`, so nobody is told a false cause.
3. Store the row, and mark the thread of a matching mailbox message unread and not archived. The thread is marked only when the row is new or its kind changed, so an event that comes twice does not undo "read".
4. Acknowledge that message. When the database fails, retry only that message.

An event that arrives before its send is saved still shows on the message, but does not mark the thread unread. Batches wait 5 seconds, which makes this rare.

Consumer settings: `batch_size` 10, `max_wait_time_ms` 5000, `max_retries` 10, `retry_delay` 300.

## API

`Message` (reading) and `TransactionalMessage` get `deliveryProblems`, an array of `{ detail, isPermanent, kind, occurredAt, recipient }`, empty when there are none, ordered by recipient. An app that reads its own message gets it too. The rows of the app log list get `deliveryProblemKind`, null when there is none. The access checks stay as they are: problems are only read together with a message the caller may already read.

## Deploying

Changed on 2026-12-26 after the approval, because the test showed a simpler way: the queue is connected through REST after the Worker is deployed, not through the Worker config. A queue problem can then never fail the Worker deploy, and nothing about the queue makes the Worker deploy again.

- `plan` looks for a queue named `courier-crow`, its consumer and its subscriptions, and lists what is missing: `+ read delivery problems from a queue` and, per domain, `+ report delivery problems`.
- The order is: Worker, queue, consumer, subscriptions. Each step looks at what is there, so a deploy that stopped halfway is finished by the next one. Subscriptions are made only once the Worker reads the queue.
- When the token may not use queues, that is a note in the plan and not a change. Otherwise every plan would show a change that can never be made, and a deploy without `--yes` in a pipeline would fail.
- An existing queue with the name is reused, as the database and the bucket are. When something else reads it, deploy leaves it alone and warns.
- A domain that leaves the config loses its subscription. A subscription is only touched when it points to our queue.
- A domain gets its subscription when its sending is set up, in the same deploy when that works at once.
- After subscribing, deploy prints `Delivery problems for <domain> are reported from now on. It can take about 10 minutes before the first ones show.`

Everything here warns and goes on.

**Permissions.** The test token could create the queue and the subscription, but which permissions it has could not be read. The build adds `Account > Queues > Edit` as the tenth in `permissions.ts`, which feeds `init`, `doctor` and the token link. The check on the real account tries a token with only the nine documented permissions, and the tenth goes again if that is enough. It is marked optional there: `doctor` shows a warning instead of a failure when it is missing, because `deploy` stops on any failed check and tokens made before this must keep working.

## Errors

| When | What happens |
|---|---|
| The token may not use queues | Note in the plan: `Delivery problems will not be shown: the Cloudflare API token cannot manage queues. Add the permission Account > Queues > Edit to the token and run deploy again.` |
| The queue cannot be created | Warning: `The queue for delivery problems could not be created. Mail works, but bounces will not be shown. Run deploy again to retry.` |
| The queue cannot be read | Note in the plan: `Delivery problems could not be checked: Cloudflare did not list the queues. Mail works. Run deploy again to retry.` |
| The Worker cannot be connected | Warning: `The Courier Crow app could not be connected to the queue for delivery problems. Mail works, but bounces will not be shown. Run deploy again to retry.` |
| Something else reads the queue | Note in the plan: `Delivery problems will not be shown: another program reads the queue courier-crow. Remove its consumer in the Cloudflare dashboard and run deploy again.` |
| A subscription fails | Warning: `Delivery problems will not be shown for <domain>: Cloudflare did not accept the subscription. Mail works. Run deploy again to retry.` |
| A subscription cannot be removed | Warning: `Cloudflare still reports delivery problems for <domain>. Run deploy again to remove the subscription.` |
| An event cannot be read | Logged, then acknowledged: `A delivery event could not be read and was skipped.` with its type only |
| Storing fails | Logged, then retried: `A delivery event could not be stored. It will be tried again.` |
| An event type we do not know | Acknowledged and ignored |

## Docs to change

`docs/using-the-app.md` (what Sent means), `docs/sending-from-apps.md` ("Bounces are not reported"), the known gaps in `docs/troubleshooting.md` and `README.md`, and in `2026-11-23-mailbox-design.md` the known gap and open question 10. The gap for series stays.

## Done when

On the real account, a mail to an address that does not exist shows `Not delivered` within a minute, its thread is unread, and a second mail to the same address gets the blocked notice.
