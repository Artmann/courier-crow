# Courier Crow: email for side projects, defined in code

The product got its name, Courier Crow, in slice 5 (see [2026-11-25-first-release-design.md](2026-11-25-first-release-design.md)). The word mailbox in this document is the domain word: an address people read mail in.

## Context

Email is a recurring hurdle for side projects. Each project needs mailboxes, transactional mail and some outreach, and the usual answer is several paid services (Google Workspace per seat, a transactional provider, a mailbox API). The goal is a TypeScript library, in the style of SST or Alchemy, where one repo declares domains, mailboxes, people, templates and sequences, and a `deploy` command makes it real in the owner's own Cloudflare account for about $5 a month.

This document is the design for the whole product and the scope for the first slice. All five slices are built on `main`, but nothing has run against a real Cloudflare account yet: the spike (Build order, step 0) is still open, and its questions are listed under "Open questions for the Cloudflare spike". Where building changed the design, the text below says what was built, and "Changes made while building" at the end lists each change with its reason.

## Decisions made with Chris

| Topic | Decision |
|---|---|
| Mailbox type | Our own web UI. No IMAP, no Apple Mail or Outlook. |
| Platform | Everything in one Cloudflare account. |
| Outreach | Hand-written, low volume, sent as normal mail from a mailbox. No automated cold sequences. |
| Audience | Chris plus a few collaborators. One deployment serves all side projects. Clean enough to open-source later. |
| Deploy | Split: Wrangler deploys the fixed apps, our CLI syncs the mail config. |
| First slice | Foundation and mailboxes. |
| New-mail notifications | None in slice 1. The UI shows an unread count in the tab title. Notifications come later. |
| Stack | Bun monorepo, TypeScript 7, Effect for all backend code, layout from the reference image. |

## Goals, non-goals, anti-goals

**Goals**
- Add a domain and its mailboxes by editing one config file and running one command.
- Read, reply and compose in a web UI that works well on a phone.
- Declare who can open which mailbox in code.
- No per-seat or per-mailbox cost.

**Non-goals (whole product)**
- IMAP, POP or SMTP access for mail apps.
- Automated cold outreach, warm-up, prospect lists.
- Calendar, contacts sync, or other Workspace features.
- Hosting for other people's accounts (multi-tenant SaaS).

**Anti-goals**
- Mail silently lost. A message that arrives must be stored or rejected with a bounce, never dropped.
- `deploy` deleting stored mail because a line was removed from the config.
- Setup that needs clicking through the Cloudflare dashboard for each new domain.

## Constraints found during research

- Cloudflare Email Routing receives mail for free and can hand each message to a Worker. Message size limit is 25 MiB. The domain must use Cloudflare DNS.
- Cloudflare Email Service sends mail on Workers Paid: 3,000 a month included, then $0.35 per 1,000. Its FAQ says transactional only, no marketing. Replies from a mailbox and one-to-one mail are fine. Series (slice 3) are a grey area, so the sender is a pluggable part with Cloudflare as default.
- Sending limits: 50 recipients and 32 attachments per message. New accounts start with a low daily quota that Cloudflare does not publish.
- We cannot set `Message-ID` on outgoing mail (`E_HEADER_NOT_ALLOWED`). `In-Reply-To` and `References` are allowed. `send()` returns the `messageId` Cloudflare assigned.
- Bounces go to Cloudflare's `cf-bounce` return path, not to the mailbox. Cloudflare reports them to a queue: see [delivery problems](2026-12-26-delivery-problems-design.md).
- Routing can be set up fully through the API (enable DNS, catch-all rule with a `worker` action). Onboarding a sending domain is documented for the dashboard only. An API endpoint exists (`POST /zones/{zone_id}/email/sending/subdomains`) but it is unconfirmed that it covers the whole flow.
- What happens when the `email()` handler throws is not documented.
- TypeScript 7.0 is stable. Its programmatic API arrives in 7.1, so tools that depend on it (for example the Effect language service plugin) may not work yet. Check before relying on them.
- Alchemy v2 is Effect-based but still in beta. We do not depend on it. The sync step can be wrapped as Alchemy resources later.
- `AGENTS.md` prefers MongoDB/Esix and Zod. For this project we use D1 and R2 and Effect Schema instead, so nothing lives outside Cloudflare and the backend has one validation library. Update `AGENTS.md` to say so.

## Approaches considered for `deploy`

1. **Build on Alchemy v2.** Least code, diffing and state for free. Rejected for now: beta API, and most of our config is rows in our own database, not cloud resources.
2. **Our own deploy engine** that creates Workers, D1, R2, DNS and mail config. Rejected: writing state and diffing for infrastructure is the hard part of such tools and not our problem.
3. **Split (chosen).** Wrangler deploys Workers, D1 and R2. Our CLI syncs DNS and routing through the Cloudflare API and writes mailboxes, people and access to D1 through the API. The diff is small.

## Slices

All five slices are built and tested locally and in CI. None has run against a real Cloudflare account yet.

1. **Foundation and mailboxes:** built. Mailboxes on your domains, read and answered in the web app, set up by `crow deploy`. The design is this document.
2. **Transactional:** built. Apps send mail rendered from their own templates through `@couriercrow/client`, with a log per app. The design is [2026-11-24-transactional-design.md](2026-11-24-transactional-design.md).
3. **Series:** built. Timed mails to one person through Resend, sent by a Cron Trigger every 5 minutes, with unsubscribe. The design is [2026-11-24-series-design.md](2026-11-24-series-design.md).
4. **Outreach helpers:** built. Saved snippets and a contact list with a status and a note per person, worked out from the stored mail. The design is [2026-11-24-outreach-design.md](2026-11-24-outreach-design.md).
5. **Ready for other developers (Courier Crow):** built. The product's name, publishable packages (`couriercrow`, `@couriercrow/client`, `@couriercrow/core`; not published yet), `crow init`, `crow doctor`, frozen migrations, deploy credentials for CI, and branding. The design is [2026-11-25-first-release-design.md](2026-11-25-first-release-design.md).

Each later slice got its own design pass.

## Slice 1 design

### What the user writes

In a separate repo that depends on the library:

```ts
// mail.config.ts
import { defineMail } from 'couriercrow'

export default defineMail({
  domains: {
    'acme.dev': {
      mailboxes: {
        billing: { people: ['chris'] },
        hello: { people: ['chris', 'sam'] }
      }
    }
  },
  app: { hostname: 'mail.acme.dev' },
  people: {
    chris: { email: 'chris@example.com', name: 'Chris' },
    sam: { email: 'sam@example.com', name: 'Sam' }
  }
})
```

Then `crow plan` shows what would change and `crow deploy` applies it.

### Monorepo layout

```
apps/
  api/        Worker: Effect HttpApi, inbound email handler, D1 + R2
  web/        The web app: React, Tailwind, shadcn/ui, served as Worker static assets
packages/
  core/       Config DSL (defineMail), domain model, Effect Schemas, shared types
  cli/        `crow plan` and `crow deploy`
  ui/         Shared React components
.github/workflows/ci.yml, .oxlintrc.json, bunfig.toml, turbo.json, tsconfig.base.json
```

`packages/cli` is added to the reference layout because the CLI has Node/Bun-only dependencies that should not leak into the Worker bundle.

### Domain model (`packages/core`)

Names follow how people talk about mail.

- **MailDomain**: a domain we receive and send for. It has one state, `active`: a domain row exists while the domain is in the config. Whether its DNS and sending are set up is Cloudflare's state, which `plan` reads.
- **Mailbox**: an address on a domain (`hello@acme.dev`). States: `active`, `archived`, `purging`. A purging mailbox is being deleted by `crow purge` (see Deleting mail): people no longer see it, it receives nothing and it is never restored. An archived mailbox keeps its mail, rejects new mail, and is read-only: the people who still have access can read it, and nothing can be drafted, uploaded, sent, retried or discarded in it.
- **Person**: someone who can sign in, identified by their personal email.
- **MailboxAccess**: a person may open a mailbox. Archiving a mailbox keeps the access of people who are still in the config. Removing a person takes their access away everywhere.
- **Thread**: messages grouped by `Message-ID`, `In-Reply-To` and `References`. Has `read`/`unread` and `open`/`archived` per mailbox. A draft never moves its thread to the top or reopens it.
- **Message**: a discriminated union. `ReceivedMessage` | `Draft` | `QueuedMessage` | `SentMessage` | `FailedMessage` (with the reason). Only a `Draft` can be sent or discarded. Only a `FailedMessage` can be retried. Drafts in a shared mailbox are shared: everyone with access sees them, can edit, send or discard them, and the sender name is the person who presses Send.
- **Attachment**: metadata in D1, bytes in R2.

Addresses, domain names and ids are branded types built with Effect Schema.

### Receiving mail (`apps/api`)

1. Email Routing has one catch-all rule per domain that sends to the API Worker's `email()` handler.
2. The handler looks up the recipient, ignoring case and any `+tag` part. Unknown or archived mailbox: `setReject('No such mailbox: <address>')` so the sender gets a bounce. A recipient that is not an address is echoed as it came. A message over 25 MiB is rejected with `Message is larger than 25 MiB`. Cloudflare picks the SMTP code. A message addressed to two of our mailboxes arrives once per recipient and is stored in each.
3. Store the raw message in R2 first, under a key made from a hash of its content, then parse it (postal-mime) and write the message, thread and attachment rows to D1. If parsing fails, keep the raw message and store a row marked unparsed so the UI can still show it and offer the raw download. The `Reply-To` addresses (at most 20, each checked) are stored; a reply goes to the first one, or to `From` when there is none.
4. If storing in R2 or D1 fails, the handler throws, so the sending server is told to retry. That a thrown error does this is still to be confirmed in the spike.

SPF, DKIM and DMARC results are read only from the `Authentication-Results` header that Cloudflare's receiving servers add, recognised by its host name (`app.authenticationHost` in `mail.config.ts`, which deploy passes to the Worker as `AUTHENTICATION_HOST`; a change shows in the plan and deploys the Worker again). That host name is not known until the spike, so it is left out and every message shows `Not checked`. This is a known gap; once the name is known it is set in the config, with no code change. There is no spam filter in slice 1. This is a known gap.

### Storage without transactions

D1 has no transactions. Every write path is ordered so a failure at any step leaves nothing visible that is wrong, and running it again completes it. For a message: raw bytes in R2, then the thread row (invisible until it has a message), then the attachment rows, then the message row, which is the commit marker. Every read needs a message row. The thread's time and flags are updated last, and a flag on the message row says whether that happened, so a retry or a duplicate delivery finishes it. A save that nothing retries (the outcome of a send) is finished by the daily run, at most 105 a day (what fits in its share of D1's queries per invocation), once it is an hour old. A duplicate delivery finishes the save it duplicates the same way: party rows again from the stored message row, then the thread. The comment at the top of `apps/api/src/database/thread-repository.ts` has the full order. Header values that are stored are capped (subject 1000 characters, 200 recipients, 50 references, sender name, `In-Reply-To`, authentication results, a failure reason and the provider's message id 998 characters, an attachment's filename and content type 255, text and HTML 500 KB; an address longer than 254 characters is not an address) so a row stays under D1's row limit.

Mail rows are deleted in five places only, and `deploy` is not one of them:

1. `crow purge <address>`: an archived mailbox and all its mail, from the terminal, after typing the address. Purge first marks the mailbox `purging` (one conditional update from `archived`), then deletes its stored files, then its rows in chunks of at most 500 per statement, the mailbox row last. A purging mailbox receives nothing (mail to it bounces like mail to an archived one) and is never restored: `POST /api/admin/changes` refuses with `<address> is being purged and cannot be restored. Run purge again to finish, then add the mailbox as new.` Each API call does part of the work and says whether it finished; the CLI calls again until it has, and running purge again after an interruption goes on where it stopped.
2. The empty thread and attachment rows of a save that lost a race to a duplicate.
3. The uploads a draft lets go of.
4. A discarded draft, only while it is a draft: the message row first (one conditional delete, the commit point, so a send that claims the draft afterwards finds nothing), then its attachment rows and their files, then its thread if nothing is left in it.
5. Uploads that no draft took for 24 hours (`uploaded_at`, set when the file came in): a Cron Trigger runs the Worker's scheduled handler once a day at 03:00 UTC, which deletes at most 500 such rows in one statement and then their files.

The last four only ever delete what was never committed as mail. Config rows (domains, people, access) are deleted when the config says so.

### Sending mail

Compose and reply create a `Draft` on the first change and save it as the person types, then send through the `send_email` binding. The sender is an Effect service (`MailSender`) with one Cloudflare implementation, so slice 3 can add another. Outbound messages set `In-Reply-To` and `References` so threads hold together on the other side. `References` carries the first id and the last 10, which RFC 5322 allows, so a long thread cannot make the header too long; it is sent even when the parent has no id. We store the `messageId` that `send()` returns and thread on it. The From address must be an active mailbox the person has access to, and the display name is the person's name. The 25 MiB limit counts attachments at their base64 size (4 bytes for every 3), in the API and in the web app.

A draft can be discarded (`DELETE /api/drafts/:id`) by anyone with access, while it is a draft and the mailbox is active. A draft that was claimed for sending answers `This message was already sent and can no longer be discarded.`, and one that was already discarded answers 404 `This draft no longer exists.`

Send claims the draft (draft to queued) with one conditional update, so pressing Send twice sends once. A send can end without knowing whether Cloudflare took the message (a timeout, a network error). The message is then failed and marked uncertain, and Retry asks first: the API answers 409 with `This message may already have been sent. Check with the recipient, then confirm to send it again.` until the retry is confirmed. A definite refusal is retried without asking.

The claim stores when it happened (`queued_at`). A crash between Cloudflare accepting the message and the save leaves it queued. After 5 minutes the thread shows `This message has been sending for a while. It may or may not have been sent.` with a `Stop waiting` button, which calls `POST /api/messages/:id/give-up`: one conditional update on the state and the age of the claim moves it to failed and uncertain, so sending it again asks first. Earlier than that the API answers 409 `This message started sending less than 5 minutes ago. Wait a little, then refresh.`

Bounces that arrive after sending show on the message: see [delivery problems](2026-12-26-delivery-problems-design.md). The UI says what "Sent" means: the confirmation reads `Sent. Cloudflare accepted it for delivery. If it bounces, this conversation becomes unread and says so.` and a sent message carries a `Sent` label whose title is `Accepted by Cloudflare for delivery`.

### Sign-in and access

Cloudflare Access sits in front of the web UI and API. It is free for up to 50 users and means we write no password or session code. The API verifies the Access JWT, maps its email to a `Person`, and checks `MailboxAccess` on every request. `deploy` syncs the list of allowed emails to the Access policy. (My call. The alternative is our own magic-link sign-in, which is more code to get right.)

The web UI and the API are served from one hostname (`app.hostname` in the config) so there is one Access application and no CORS. The Access session is set long (a month) and the UI sends the reader to sign in again when a request comes back as a login redirect; an upload that fails as a network error asks `/api/me` to tell an expired session from being offline. The CLI's admin endpoint is reached with an Access service token, identified by its client id.

The Access cookie is `SameSite=Lax`: deploy creates the application with it, and puts it back (`~ update Access application settings` in the plan) when an existing application has another value. The Worker refuses any API request other than GET and HEAD whose `Sec-Fetch-Site` header is `cross-site`, so another site cannot make a signed-in browser change something. A request without the header (the CLI) passes.

### Web UI (`apps/web`)

Mobile first, then widened with Tailwind breakpoints.

```
Phone                          Desktop
┌──────────────────────┐       ┌────────────┬──────────────┬──────────────────┐
│ hello@acme.dev    ▾  │       │ acme.dev   │ Sam Lee      │ Re: Pricing      │
├──────────────────────┤       │  hello  3  │ Re: Pricing  │                  │
│ ● Sam Lee      10:42 │       │  billing   │ ──────────── │ Sam Lee  10:42   │
│   Re: Pricing        │       │ other.io   │ Stripe       │ Hi, thanks for…  │
│   Stripe       09:10 │       │  support 1 │ Your payout  │                  │
│   Your payout        │       │            │              │ [ Reply ]        │
├──────────────────────┤       └────────────┴──────────────┴──────────────────┘
│            [ Compose ]│
└──────────────────────┘
```

Screens: mailbox switcher, thread list (unread, archived filter, search), thread view with attachments, compose and reply. Search uses D1 full-text search over subject, sender and body text. Mailbox addresses in the URL match in any case. Compose and reply have Send, Close and Discard; Discard asks first when the draft has text or an attachment. A draft of a thread can be edited or discarded from its row.

HTML mail is prepared in the page, because the frame runs no scripts, in layers:

1. `<style>` blocks lose the `<!--` and `-->` markers that Outlook and newsletters wrap them in; a block that still holds a `<` is dropped.
2. DOMPurify, HTML profile only: no svg, math, template, forms, frames, scripts, meta, base or link, and no shadow-root attributes.
3. Our own pass: links must be absolute `http`, `https` or `mailto` and open in a new tab without an opener; images keep only `https` (unless the reader blocks images) or `data:image` sources; remote references in CSS are blanked. The two passes run until the result stops changing, or the message is shown as text.
4. A Content-Security-Policy and `referrer=no-referrer` meta inside the document.
5. A sandboxed iframe (`allow-popups allow-popups-to-escape-sandbox allow-same-origin`, no scripts). Same origin lets the app measure the mail and show it at its full height. It is safe only as long as `allow-scripts` is never added.
6. App-level headers from `_headers` on the static assets.

Remote images are shown unless the reader blocks them under Settings. Images from the app's own address are never loaded.

Text that could not be saved (the last save failed, or the session expired and the page reloads) is kept in `sessionStorage`, at most 10 drafts and, apart from them, 10 contact notes, and offered again with Reopen draft and Discard. In an archived mailbox it is shown read-only, to be copied, with Discard. A From mailbox that is archived while the form is open stays shown as `(archived)` and Send is disabled.

### `crow plan` and `crow deploy` (`packages/cli`)

1. Load and validate `mail.config.ts` with Effect Schema.
2. Deploy the app with Wrangler if it is missing or its build changed. `bun run build` in the repository builds the web app, the Worker and `packages/cli/bundle/`, which holds both, the migrations, the Wrangler config and `version.json`: a build id made of the CLI version and a hash of the Worker, the web files, the migrations and the Wrangler config template. Deploy fills that id into the Worker's `APP_VERSION` and compares it with what the running app answers. On first run the CLI creates the D1 database and R2 bucket, runs migrations, and creates the Access application and service token (stored in `.courier-crow/credentials.json` next to the config, which is added to `.gitignore`). Later runs apply new migrations.
3. Read current state: Cloudflare (zone, Email Routing, sending domain, Access policy) and our API (domains, mailboxes, people, access).
4. Print the difference. `plan` stops here.
5. Apply: enable Email Routing and its MX and SPF records, onboard the sending domain and its DKIM records, set the catch-all rule, update the Access policy, then upsert domains, mailboxes, people and access through an admin endpoint protected by a deploy token.

Removal rules:
- A mailbox removed from the config is archived, never deleted. The people who are still in the config keep reading it. Deleting mail needs an explicit `crow purge <address>` with confirmation.
- A domain removed from the config stops receiving (catch-all rule removed) and its mailboxes are archived. The domain row goes; the archived mailboxes and their mail stay.
- A person removed from the config loses access at once: their access rows are revoked first, in their own batch, and their open Access sessions are ended as far as the token allows.
- `mail.config.ts` needs at least one person. Domains and mailboxes may be empty.

Domains that already have mail set up: if the domain has MX records or Email Routing rules that we did not create, `deploy` stops and lists them. `--take-over` deletes exactly the records and rules that the plan showed, by id, and stops if new ones appeared while the person was confirming. The same flag replaces a Worker named `courier-crow` that is not ours. Old mail from the previous provider is not imported in slice 1. (My call.)

Onboarding a sending domain is tried through the API. If it fails, `deploy` prints a warning with a direct link to the one dashboard step and goes on: receiving works without sending. The next `deploy` tries again. This is the only allowed exception to "no dashboard clicking".

### Migrations

The D1 schema lives in `apps/api/migrations`, applied by `wrangler d1 migrations apply` in the order of their names before the Worker is deployed. The migrations are part of the build id, so a version with a new one is always deployed.

- `0001_initial.sql` is released and frozen (since slice 5). A test keeps its SHA-256 and fails with `0001_initial.sql is released and must not change. Add a new migration file.` when it differs.
- Every later change is a new file, `000N_<what>.sql`, numbered without a gap. A test applies all of them in order to an empty database and compares the schema with `apps/api/src/database/schema.snapshot.sql`; `bun run --cwd apps/api schema:snapshot` writes it after a migration is added on purpose. The API tests build their database from the same files.
- The compatibility rule: a migration must work while the previous Worker version still runs, because deploy applies it before the new Worker is live and a deploy can stop in between. Add tables and columns (with defaults where rows exist); never drop or rename a table or column in the release that stops using it. Drop or rename only in a later release, once no deployed Worker reads it.

### Error messages

| Situation | Message |
|---|---|
| Domain not on Cloudflare | `acme.dev is not a zone in this Cloudflare account. Add the domain to Cloudflare and point its nameservers there, then run deploy again.` |
| Token missing a zone permission | `The Cloudflare API token is missing a permission for acme.dev. It needs Zone > DNS > Edit, Zone > Email Routing Rules > Edit, Zone > Email Sending > Edit and Zone > Workers Routes > Edit. Update the token and run again.` |
| Token missing an account permission | `The Cloudflare API token cannot manage <what> in this account. Add the permission <permission> to the token and run deploy again.` (D1, R2, Workers, Access applications and service tokens) |
| Token cannot read the Access organization | `The Cloudflare API token cannot read the Access organization. Add the permission Account > Access: Organizations, Identity Providers, and Groups > Edit to the token and run deploy again.` |
| Token or account id not set | `Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID before running crow. Create a token in the Cloudflare dashboard under My Profile > API Tokens with these permissions: <the full list>.` |
| Account id wrong | `Cloudflare could not find the account (HTTP 404). Check CLOUDFLARE_ACCOUNT_ID.` |
| Existing mail setup | `acme.dev already has MX records pointing to <host> and 2 Email Routing rules. Deploying would move incoming mail to Courier Crow and replace those rules. Run deploy with --take-over to continue.` (singular forms, and only the parts that apply) |
| Setup changed while confirming | `acme.dev changed while you were confirming: new MX records or routing rules appeared. Run deploy --take-over again to see and confirm them.` |
| Old MX records cannot be removed | `The Cloudflare API token cannot remove the old MX records of acme.dev. Add the permission Zone > DNS > Edit to the token and run deploy again.` |
| A Worker named courier-crow that is not ours | `A Worker named courier-crow already exists in this account and is not a Courier Crow app. Deploying would replace it. Run deploy with --take-over to replace it, or rename that Worker.` |
| app.hostname changed | `A Courier Crow app is already deployed at <old hostname>. Changing app.hostname moves the app; run deploy with --take-over to replace the Worker and set up <new hostname>.` |
| App not built (source checkout) | `The Courier Crow app has not been built yet. Run bun run build in the Courier Crow repository, then run <plan or deploy> again.` (the command the person ran) |
| App incomplete (installed package) | `The couriercrow package is incomplete (missing <path>). Reinstall it with bun add couriercrow and run <plan or deploy> again.` |
| Sending not onboarded (warning) | `Sending is not set up for acme.dev yet. Receiving works. Finish the step at https://dash.cloudflare.com/<account>/acme.dev/email/sending, then run deploy again.` |
| Not on Workers Paid (warning) | `Sending mail needs the Workers Paid plan ($5 a month). Upgrade the account in the Cloudflare dashboard, then run deploy again. Courier Crow needs that plan for D1's query limits too: without it the daily clean-up and received mail with many attachments fail.` |
| Unknown person in mailbox | `Mailbox hello@acme.dev lists "sam", but there is no person named "sam" under people. Add them or remove the name.` |
| Person listed twice | `Mailbox hello@acme.dev lists "sam" twice. Remove the duplicate.` |
| Two people, one email | `People "chris" and "sam" both use chris@example.com. Give each person their own email.` |
| No people | `mail.config.ts needs at least one person under people. Add yourself.` |
| Config of the wrong shape | One line per wrong entry, naming it with quoted path segments and saying what to write: `domains."acme.dev".mailboxes.hello needs a people list, for example { people: ['chris'] }.`, `people.chris needs an email and a name.`, `app.hostname must be a host name in lower case, for example 'mail.acme.dev'.` A domain key that is not a domain name and an unknown setting are errors too. |
| Signed in but not under people | `chris@other.com is not listed under people in mail.config.ts. Ask the owner to add you.` |
| Send from mailbox without access | `You do not have access to billing@acme.dev. Ask the owner to add you to that mailbox in mail.config.ts.` |
| Write in an archived mailbox | `hello@acme.dev is archived. Add it back to mail.config.ts and deploy before sending from it.` |
| Request from another site | `This request came from another site and was refused.` |
| Too many recipients | `This message has 62 recipients. The limit is 50. Remove some recipients or send it in two parts.` |
| Attachment too large | `This message is 31 MiB. The limit is 25 MiB. Remove an attachment or share a link instead.` (the size as sent, base64 included) |
| Received message over 25 MiB | `setReject('Message is larger than 25 MiB')` |
| Daily sending quota reached | `Cloudflare's daily sending limit for this account is reached. The message is saved under Failed. Retry tomorrow, or ask Cloudflare to raise the limit.` |
| Rate limited | `Cloudflare is limiting how fast this account can send. The message is saved under Failed. Wait a minute and retry.` |
| Send failed | `The message to sam@lee.co was not sent: <provider reason>. It is saved under Failed. Open it and choose Retry.` |
| Send outcome unknown | `We could not confirm that the message to sam@lee.co was sent. Check with the recipient before sending it again.` |
| Retry of an uncertain send | `This message may already have been sent. Check with the recipient, then confirm to send it again.` |
| Discard after the draft was sent | `This message was already sent and can no longer be discarded.` |
| Reply to a draft, a queued or a failed message | `You can only reply to a message that was received or sent.` |

### Left to the builder

- Router and data-fetching choice in `apps/web`, and whether it is built with Vite and the Cloudflare plugin or Bun's bundler. Check current Cloudflare docs.
- D1 schema details and migrations.
- How tests reach D1 and R2 locally (Miniflare under `bun test` if it works, otherwise the Workers Vitest pool for `apps/api` only).
- How the second repo consumes the library before it is published (`bun link` or a Git dependency).
- Exact Cloudflare API calls for Email Routing, sending domains and Access. Read the current docs; Email Service is in beta and may have changed.

## Build order

0. Spike on a spare domain, thrown away afterwards. It answers four things the docs leave open: one Worker both receiving (`email()`) and sending (`send_email`); what the sender sees when `email()` throws; whether a sending domain can be onboarded through the API; whether bounce events can be read. It also confirms Access apps and policies can be managed through the API. Bring the answers back into this design before step 3.
1. Monorepo scaffold to match the reference image: workspaces, `turbo.json`, `tsconfig.base.json`, oxlint, TypeScript 7, CI. Update `AGENTS.md` for D1 and Effect Schema.
2. `packages/core`: config DSL, schemas, domain model, with unit tests.
3. `apps/api`: D1 schema, inbound handler, thread and message endpoints, sending, Access JWT check.
4. `packages/cli`: `plan` and `deploy`.
5. `apps/web`: the mailbox UI.
6. Second repo with a real `mail.config.ts` for one domain.

Before step 1, save this design to `docs/superpowers/specs/2026-11-23-mailbox-design.md`, run `git init`, and write the detailed task plan for slice 1.

## Verification

- `bun test` across the workspace: config validation, thread grouping, message state transitions, the diff in `plan`, and API tests that post a raw message to the inbound handler and assert the stored rows and R2 objects.
- `bunx tsc --noEmit`, `oxlint` and CI green.
- End to end on a real spare domain:
  1. `crow plan` lists the expected DNS, routing and mailbox changes. `crow deploy` applies them, and a second `plan` shows no changes.
  2. Send mail from Gmail to `hello@<domain>`. It appears in the UI within a minute, with attachments.
  3. Reply from the UI. It lands in the Gmail inbox, in the same thread, passing SPF and DKIM.
  4. Mail to an undeclared address bounces with `No such mailbox`.
  5. A person without access cannot see or send from a mailbox.
  6. Remove a mailbox from the config and deploy. Its mail is still there and readable for its people, archived, nothing can be sent from it, and new mail to it bounces.
  7. Check the UI on a phone-sized screen.

## Open questions for the Cloudflare spike

Collected while building, from all five designs and the build log. Each is answered on a spare domain before the first real deploy, and the answer goes back into this document. For each: what in the code depends on the answer, and what to change if the answer is "no".

### Receiving

1. What does the sending server see when `email()` throws, and does it retry later? Depends: `handle-email.ts` throws when R2 or D1 fails, so the sender tries again. If not: reject with a temporary error instead of throwing, or keep the raw message somewhere first.
2. What is the real authserv-id of Email Routing's `Authentication-Results` header (the value for `app.authenticationHost`, which becomes `AUTHENTICATION_HOST`), and does Cloudflare strip a forged header with that id or put its own above it? Send a forged one and inspect the raw message. Depends: `readAuthentication` in `parse-mail.ts` trusts only the topmost header with that id. If not: leave the variable empty, so every message shows `Not checked`.
3. Does the Workers Free CPU limit let `email()` hash and parse a 5 to 25 MiB message? Depends: `receive-mail.ts` hashes and parses in one call. Courier Crow needs Workers Paid anyway for D1's query limits (question 30), so this matters only for an account that runs without it. If not: say that large mail needs Workers Paid, or lower the receive limit.

### Sending through Cloudflare

4. Can one Worker both receive (`email()`) and send (`send_email`)? Depends: the one Worker in `worker.ts` with the `SEND_EMAIL` binding. If not: send from a second Worker reached through a service binding.
5. Does `send_email` accept `In-Reply-To` and `References`, and `Uint8Array` attachment content, and what is the format of the returned `messageId`? Depends: `outgoing-message.ts` and `mail-sender.ts` (threading, `withBrackets`). If not: leave out what it refuses (threads then split on the other side) and encode attachments the way it wants.
6. What are the real error codes for the daily limit and the rate limit, and what does `E_DELIVERY_FAILED` mean? Depends: the refusal codes and the limit notices in `mail-sender.ts`; `E_DELIVERY_FAILED` counts as uncertain. If they differ: change those lists and notices.
7. What is the longest `References` header `send_email` accepts? Depends: `outgoing-message.ts` sends the first id and the last 10. If shorter: keep fewer ids.
8. How large an HTML body does `send_email` accept? Depends: the 500 KB limit for HTML and for text in `sendLimits` (`packages/core`), used by the transactional API. If smaller: lower the limit and its message.
9. Can a sending domain be onboarded through the API, and does `GET /email/sending/subdomains` name the apex as the domain? Depends: `OnboardSending` in `plan.ts` and `cloudflare-live-zone.ts`. If not: `OnboardSending` repeats on every plan, so read the onboarded state another way and keep the warning with the dashboard link.
10. Can bounce or delivery events be read through an API or binding? Answered on 2026-12-26: yes, through event subscriptions and a queue. See [delivery problems](2026-12-26-delivery-problems-design.md).

### Access and service tokens

11. Can Access applications and per-application policies be managed through the API as the CLI does it? Depends: `cloudflare-live-access.ts` and `first-run.ts`. If not: deploy prints the dashboard steps and the README describes them.
12. Does Access accept an allow policy with an empty include? Depends: nothing; the config needs at least one person, and the `Courier Crow apps` policy is deleted when no app has a token. If not: nothing changes.
13. What SameSite value does `CF_Authorization` have by default, and does `same_site_cookie_attribute: 'lax'` take effect? Depends: the application deploy creates and the `UpdateAccessApplication` plan line. If not: drop that plan line; the Worker's `Sec-Fetch-Site` check still refuses cross-site writes.
14. `PUT /access/apps/:app` has no partial form. Sent with only the writable fields, and without `policies`, `scim_config`, `oauth_configuration` and `mfa_config`, does it keep what is left out (the attached people, deploy and apps policies, identity providers chosen by hand, SCIM, OAuth and MFA settings), and does it accept a body without `id`, `aud` and timestamps? Depends: the writable-field list in `cloudflare-client.ts` and `updateAccessApplication` in `cloudflare-live-access.ts`. If not: send back what was read for those parts, or stop changing the cookie and ask for it in the dashboard.
15. Does Access let a service token through when it is in a second non-identity policy (`Courier Crow apps`) beside the deploy token's own policy? Depends: `setAppsPolicy` in `app-credentials.ts`. If not: put the app tokens in the deploy token's policy.
16. Which claims does the Access JWT of a service token carry: is `common_name` the client id, is `email` absent or an empty string, and is there a `sub`? Depends: `access-jwt.ts` and `identity.ts`, which tell the deploy client, a sending app and an unknown client apart by `common_name` and treat an empty `email` as none. If not: read the client id from the claim that carries it.
17. Does an Access application on `mail.acme.dev/u/*` with a `bypass` policy (`include: [{ everyone: {} }]`) win over the app's own application, so recipients reach the unsubscribe page and its one-click POST without signing in while every other path still needs Access? Does `GET /access/apps?domain=mail.acme.dev/u/*&exact=true` find it, and do its `domain`, `destinations` and `self_hosted_domains` read back as the coverage check expects? Depends: `OpenUnsubscribePage` and `RemoveUnsubscribeBypass` in `plan.ts` and `deploy.ts`, and `coversExactly` in `cloudflare-client.ts`. If not: unsubscribe works by mail only (the mailto in `List-Unsubscribe`), and the page needs a hostname of its own.
18. Do the README's Zero Trust steps (a team name, the Free plan, the One-time PIN login method) let people outside the Cloudflare account sign in? Depends: the README only. If not: rewrite those steps.

### DNS and routing API

19. What are the Email Routing MX host names, and what do the routing and catch-all reads return on a zone that never enabled Email Routing? Depends: `cloudflare-live-zone.ts` (which MX records count as foreign, `EnableRouting`, `SetCatchAll`). If they differ: change that host list and how those reads are parsed.
20. Which token permissions are really needed, and is reading DNS enough for some of the calls? Depends: `permissions.ts`, which the error messages and the README list use (a test keeps the README in step). If fewer: shorten that list.
21. What are the real Cloudflare error codes for an invalid token and for a missing permission? Depends: the error mapping in `cloudflare-live-api.ts`, which picks the messages in the error table. If they differ: change the mapping so each case gets its message.

### Workers, assets and secrets

22. Does Workers static assets apply `_headers`? Check with `curl -I` after the first deploy. Depends: `apps/web/public/_headers` (the CSP and frame headers of the web app). If not: the Worker sets those headers on asset responses itself.
23. Do the D1 FTS5 triggers run under `wrangler d1 migrations apply`, and survive an export and import? Depends: the `messages_search` table and its triggers in `0001_initial.sql`, used by search. If not: write the search rows in `saveMessage`.
24. Does `wrangler secret put RESEND_API_KEY --name courier-crow` with the value on stdin (not a TTY) store the secret on the deployed Worker without a prompt, from an empty folder, and does the Worker see `env.RESEND_API_KEY` at once, also in the scheduled handler? Depends: `set-secret.ts` and `wrangler.ts`. If not: store the secret through the Cloudflare API instead.
25. When `app.hostname` changes, does Wrangler detach the old custom domain from the Worker? Depends: the `custom_domain` route in `build-config.ts`. If not: deploy removes the old route itself.
26. Does `HTMLRewriter` in Workers place the series footer the way it does in Bun, where the tests run? Depends: `withHtmlFooter` in `footer.ts`. If not: the code falls back to putting the footer before `</body>`; fix the rewriter path.

### Resend

27. What does `POST https://api.resend.com/emails` really answer: the success body (`{ id }`), the error body (`{ statusCode, name, message }`), and which status and name a used-up quota, the rate limit (`rate_limit_exceeded`), an unverified domain, test mode and an invalid key give? Depends: `outcomeOf` in `resend-sender.ts`: 401 and 403 pause series, a named quota pauses them, only `rate_limit_exceeded` is a counted retry, any other 429 pauses them, 5xx and network errors are uncertain. If they differ: change that mapping.
28. Does Resend send the `List-Unsubscribe` and `List-Unsubscribe-Post` headers we pass unchanged? Depends: `unsubscribeHeaders` in `footer.ts`. If not: mail programs show no unsubscribe button (the footer link still works); use Resend's own field for it if it has one.
29. What is Resend's default rate limit per second? Depends: the 600 ms pause between series sends (`pauseBetweenSeriesSends` in `worker.ts`). If lower: make the pause longer.

### D1

30. What is the real per-invocation D1 query limit for the scheduled handler (the daily run and the 5-minute series run), the email handler and fetch, on Workers Paid and on Free? Cloudflare's D1 limits page says 1,000 queries per Worker invocation on Workers Paid and 50 on Free, with a `db.batch()` counting as one, while the Workers limits page lists 10,000 subrequests to internal services on Workers Paid and 1,000 on Free. Run a scheduled invocation and an email invocation that each issue 1,100 single statements and see where they fail. Depends: `queriesPerInvocation` (800) in `@couriercrow/core`, the daily slices in `apps/api/src/maintenance/daily-budget.ts`, 40 steps per series run, 200 changes per admin request, 100 stored attachments per received message, and the README's statement that Courier Crow needs Workers Paid. If the limit is higher: raise `queriesPerInvocation` and the bounds worked out from it. If lower: lower them.

### Setup and first release (slice 5)

31. Does the token template link (`dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=…&accountId=*&zoneId=all&name=courier-crow`) open the form with D1, Workers R2 Storage, Workers Scripts, Access: Apps and Policies, Access: Organizations, Identity Providers, and Groups, Workers Routes and DNS chosen, at Edit, for every account and zone? Cloudflare's page documents the keys `d1`, `workers_r2`, `workers_scripts`, `access`, `access_acct`, `workers_routes` and `dns` but describes `access` and `access_acct` only as "Access applications" and "Access organizations", and gives no key for Access: Service Tokens, Email Routing Rules or Email Sending; a user-token link drops unknown keys without a word. Depends: `tokenTemplateUrl` in `packages/cli/src/permissions.ts`. If keys differ or more exist: change the keys there; the list stays printed either way.
32. What does an account without Zero Trust answer to `GET /accounts/:account/access/organizations`, and does `GET /accounts/:account/access/identity_providers` list One-time PIN (type `onetimepin`) once it is added, and the Cloudflare identity provider a new organization gets? Depends: the Zero Trust lines of `crow doctor` (`doctor.ts`), which take 404 as "not set up", pass on `onetimepin`, warn on other providers only and take an empty list as unknown. If the Cloudflare provider is listed: an empty list can become a failure. If not: read the answer that does tell.
33. Does `GET /user/tokens/verify` accept the token people create from the link, and does `GET /accounts/:account/tokens/verify` accept an account-owned token? Depends: `verifyToken` in `cloudflare-live-checks.ts`, the first line of `crow doctor`. If not: verify with the endpoint that does.
34. What does `GET /accounts/:account/subscriptions` answer for an account on Workers Paid, and is the rate plan id `workers_paid` (Cloudflare's reference does not name it)? It needs Billing Read, which the token does not have by default. Depends: `accountPlan` in `cloudflare-live-checks.ts`: a `workers_paid` subscription passes; forbidden, an HTTP or decode problem and any other answer are unknown (a `?` line that never blocks). Cloudflare's reference documents only zone plan ids, so nothing marks Workers Free and the check never fails. Also: what does an account on Workers Free answer? If the id differs: change it; if Workers Free has a reliable marker, let that answer fail.
35. Do the reads `crow doctor` makes per permission answer 403 exactly when the permission is missing (D1, R2 and Workers lists, Access apps, service tokens and identity providers, a zone's Workers routes, DNS records, Email Routing rules and sending subdomains), and 404 for Email Routing and sending on a zone that never used them? Depends: `probePermission` in `cloudflare-live-checks.ts`. A read can only show read access, so a token with Read instead of Edit passes doctor and fails at deploy. If an area answers otherwise: change its read.
36. Does `bun publish` replace `workspace:*` with the version in `bun.lock`, as `bun pm pack` does, and does the published `couriercrow` run with `bunx couriercrow init` from npm? Depends: `scripts/set-version.ts`, which keeps `bun.lock` in step, and the release steps in the README. Only `pack:check` with local tarballs has run.

## Known gaps

The same list as the README's "Known gaps".

- Nothing has been run against a real Cloudflare account yet. The open questions are above.
- There is no spam filter.
- There are no notifications for new mail. The browser tab shows the unread count.
- "Sent" means Cloudflare accepted the message for delivery. Bounces and spam complaints show when Cloudflare reports them; many mail services do not report complaints.
- Two parts of sending from apps are not checked against Cloudflare yet: that a service token in a second non-identity policy (`Courier Crow apps`) is let through, and how large an HTML body `send_email` takes (questions 15 and 8).
- The log of a removed app cannot be read until the app is added back under the same name.
- Series: there is no bounce or complaint handling from Resend yet. A bounced address keeps getting the next steps, and a spam complaint does not unsubscribe.
- Series: a step's content is fixed at enrolment. Cancel and enrol again with a new key to change it.
- Unsubscribe links appear in the Cloudflare Workers logs. A link can only unsubscribe its own address.
- Series: after `app.hostname` changes, the unsubscribe links in mail already sent point to the old hostname and stop working. Unsubscribing by mail still works.
- Series: Resend's answers, an Access bypass application on a path, and `wrangler secret put` against the deployed Worker are not checked against the real services yet (questions 27, 17 and 24).
- SPF, DKIM and DMARC show "Not checked" until `app.authenticationHost` is set (question 2).
- One Courier Crow app per Cloudflare account, deployed by one person at a time.
- The packages are not published to npm yet; until they are, a config folder is set up from source with `bun link` (README, "From source").
- The token link preselects seven of the ten permissions (question 31), and doctor reads the plan only with Billing Read (question 34).

## Changes made while building

- MailDomain has one state, `active`: nothing ever wrote `pending`, and Cloudflare holds the DNS state.
- Archived mailboxes keep the access of people still in the config: otherwise "archived mailboxes keep their mail" meant nobody could read it.
- Drafts are shared and can be discarded: an abandoned compose otherwise left a permanent row for everyone.
- Drafts do not move their thread: a draft is not news for the other people in the mailbox.
- Replies go to the first `Reply-To` address: contact forms and lists send from a no-reply address.
- The UI says what "Sent" means: Cloudflare accepted it. A bounce or complaint that comes later changes the label.
- Sending onboarding is a warning with a link, not a wait: receiving works without it, and the next deploy tries again.
- SPF, DKIM and DMARC show `Not checked` until the receiving host name is configured: it is only known after the spike.
- D1 has no transactions: writes are ordered and the message row is the commit marker.
- Uncertain send outcomes are marked and a retry asks first: a timeout must not send the mail twice without a warning.
- `References` is trimmed to the first id and the last 10: long threads could make the header too long.
- The size limit counts attachments base64-encoded: that is what Cloudflare measures.
- HTML mail goes through DOMPurify and our own pass before the sandbox and CSP: the sandbox alone left links and images to the sender.
- Unsaved text is kept in `sessionStorage`: a failed last save or a session reload must not lose what was typed.
- The Access cookie is SameSite=Lax and cross-site writes are refused: a hostile page could otherwise post with a reader's session.
- The app is versioned by a build id, not the package version: a changed Worker must be deployed even when no version was bumped.
- `bun run build` builds the CLI bundle: nothing built it before, so deploy could not run from a checkout.
- The config needs at least one person: the Access policy cannot be empty.
- The error table gained the messages for account permissions, take-over of a Worker, the hostname move, the rate limit, uncertain sends, people not listed, archived mailboxes, cross-site requests and the 25 MiB receive limit.
- The outcome of a send never deletes and re-inserts rows after its commit point, and a daily job finishes a save that stopped after it: nothing else retries the outcome of a send, so a failure there left a sent message without its rows.
- A deploy finishes a hostname move that stopped halfway: once the app answers at the new hostname, what Courier Crow made for another hostname is removed, so a failed move does not leave old tokens and applications behind.
- Unsaved text keeps 10 drafts and 10 contact notes apart: many of one kind pushed out the other.
- The address pattern writes its invisible characters as `\u` escapes: the source could not be read or reviewed.
- Every invocation stays under 800 D1 queries (`queriesPerInvocation`): D1 allows 1,000 per Worker invocation on Workers Paid and 50 on Free. The daily jobs share one budget in slices, a series run sends at most 40 steps and gives up at most 50 stuck ones, an admin request takes at most 200 changes and a list of senders or viewers is written in two statements, and a received message keeps its first 100 attachments (the raw message has them all, and the message shows as cut). Courier Crow needs Workers Paid for this, not only for sending.
