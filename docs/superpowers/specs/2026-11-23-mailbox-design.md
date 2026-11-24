# Mailbox: email for side projects, defined in code

## Context

Email is a recurring hurdle for side projects. Each project needs mailboxes, transactional mail and some outreach, and the usual answer is several paid services (Google Workspace per seat, a transactional provider, a mailbox API). The goal is a TypeScript library, in the style of SST or Alchemy, where one repo declares domains, mailboxes, people, templates and sequences, and a `deploy` command makes it real in the owner's own Cloudflare account for about $5 a month.

This document is the design for the whole product and the scope for the first slice. Slice 1 is built on the branch `mailboxes-slice-1`, but it has not run against a real Cloudflare account yet: the spike (Build order, step 0) is still open, and its questions are listed under "Open questions for the Cloudflare spike". Where building changed the design, the text below says what was built, and "Changes made while building" at the end lists each change with its reason.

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
- Cloudflare Email Service sends mail on Workers Paid: 3,000 a month included, then $0.35 per 1,000. Its FAQ says transactional only, no marketing. Mailbox replies and one-to-one mail are fine. Series (slice 3) are a grey area, so the sender is a pluggable part with Cloudflare as default.
- Sending limits: 50 recipients and 32 attachments per message. New accounts start with a low daily quota that Cloudflare does not publish.
- We cannot set `Message-ID` on outgoing mail (`E_HEADER_NOT_ALLOWED`). `In-Reply-To` and `References` are allowed. `send()` returns the `messageId` Cloudflare assigned.
- Bounces go to Cloudflare's `cf-bounce` return path, not to the mailbox.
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

1. **Foundation and mailboxes** (this plan). Built.
2. **Transactional:** templates in code (React Email), send API, typed client (`mail.send('reset-password', { to, data })`), delivery log. Built; its design is `2026-11-24-transactional-design.md`. The client takes the rendered template (`template: <ResetPassword … />`) instead of a template name and data, because the templates live in the app's code.
3. **Series:** timed sequences on Cloudflare Workflows, `mail.track(user, 'signed-up')`, unsubscribe, optional second provider (Resend or SES) per domain.
4. **Outreach helpers:** saved snippets, record of who was contacted. Built; its design is `2026-11-24-outreach-design.md`.

Each later slice gets its own design pass.

## Slice 1 design

### What the user writes

In a separate repo that depends on the library:

```ts
// mail.config.ts
import { defineMail } from '@mailbox/core'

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

Then `bunx mailbox plan` shows what would change and `bunx mailbox deploy` applies it.

### Monorepo layout

```
apps/
  api/        Worker: Effect HttpApi, inbound email handler, D1 + R2
  web/        Mailbox UI: React, Tailwind, shadcn/ui, served as Worker static assets
packages/
  core/       Config DSL (defineMail), domain model, Effect Schemas, shared types
  cli/        `mailbox plan` and `mailbox deploy`
  ui/         Shared React components
.github/workflows/ci.yml, .oxlintrc.json, bunfig.toml, turbo.json, tsconfig.base.json
```

`packages/cli` is added to the reference layout because the CLI has Node/Bun-only dependencies that should not leak into the Worker bundle.

### Domain model (`packages/core`)

Names follow how people talk about mail.

- **MailDomain**: a domain we receive and send for. It has one state, `active`: a domain row exists while the domain is in the config. Whether its DNS and sending are set up is Cloudflare's state, which `plan` reads.
- **Mailbox**: an address on a domain (`hello@acme.dev`). States: `active`, `archived`, `purging`. A purging mailbox is being deleted by `mailbox purge` (see Deleting mail): people no longer see it, it receives nothing and it is never restored. An archived mailbox keeps its mail, rejects new mail, and is read-only: the people who still have access can read it, and nothing can be drafted, uploaded, sent, retried or discarded in it.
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

SPF, DKIM and DMARC results are read only from the `Authentication-Results` header that Cloudflare's receiving servers add, recognised by its host name (`AUTHENTICATION_HOST` in the Worker config). That host name is not known until the spike, so the variable is empty and every message shows `Not checked`. This is a known gap; once the name is known it is set in the config, with no code change. There is no spam filter in slice 1. This is a known gap.

### Storage without transactions

D1 has no transactions. Every write path is ordered so a failure at any step leaves nothing visible that is wrong, and running it again completes it. For a message: raw bytes in R2, then the thread row (invisible until it has a message), then the attachment rows, then the message row, which is the commit marker. Every read needs a message row. The thread's time and flags are updated last, and a flag on the message row says whether that happened, so a retry or a duplicate delivery finishes it. Header values that are stored are capped (subject 1000 characters, 200 recipients, 50 references, sender name, `In-Reply-To`, authentication results, a failure reason and the provider's message id 998 characters, an attachment's filename and content type 255, text and HTML 500 KB; an address longer than 254 characters is not an address) so a row stays under D1's row limit.

Mail rows are deleted in five places only, and `deploy` is not one of them:

1. `mailbox purge <address>`: an archived mailbox and all its mail, from the terminal, after typing the address. Purge first marks the mailbox `purging` (one conditional update from `archived`), then deletes its stored files, then its rows in chunks of at most 500 per statement, the mailbox row last. A purging mailbox receives nothing (mail to it bounces like mail to an archived one) and is never restored: `POST /api/admin/changes` refuses with `<address> is being purged and cannot be restored. Run purge again to finish, then add the mailbox as new.` Each API call does part of the work and says whether it finished; the CLI calls again until it has, and running purge again after an interruption goes on where it stopped.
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

Bounces that arrive after sending are not shown in slice 1. It is a known gap: the spike finds out whether Cloudflare exposes delivery events. The UI says what "Sent" means: the confirmation reads `Sent. Cloudflare accepted it for delivery. If it bounces, the bounce is not shown here.` and a sent message carries a `Sent` label whose title is `Accepted by Cloudflare for delivery`.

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
3. Our own pass: links must be absolute `http`, `https` or `mailto` and open in a new tab without an opener; images keep only `https` (after the reader allows images) or `data:image` sources; remote references in CSS are blanked. The two passes run until the result stops changing, or the message is shown as text.
4. A Content-Security-Policy and `referrer=no-referrer` meta inside the document.
5. A sandboxed iframe (`allow-popups allow-popups-to-escape-sandbox`, no scripts, no same origin).
6. App-level headers from `_headers` on the static assets.

Remote images stay blocked until the reader allows them.

Text that could not be saved (the last save failed, or the session expired and the page reloads) is kept in `sessionStorage`, at most 10 entries, and offered again with Reopen draft and Discard. In an archived mailbox it is shown read-only, to be copied, with Discard. A From mailbox that is archived while the form is open stays shown as `(archived)` and Send is disabled.

### `mailbox plan` and `mailbox deploy` (`packages/cli`)

1. Load and validate `mail.config.ts` with Effect Schema.
2. Deploy the app with Wrangler if it is missing or its build changed. `bun run build` in the repository builds the web app, the Worker and `packages/cli/bundle/`, which holds both, the migrations, the Wrangler config and `version.json`: a build id made of the CLI version and a hash of the Worker, the web files, the migrations and the Wrangler config template. Deploy fills that id into the Worker's `APP_VERSION` and compares it with what the running app answers. On first run the CLI creates the D1 database and R2 bucket, runs migrations, and creates the Access application and service token (stored in `.mailbox/credentials.json` next to the config, which is added to `.gitignore`). Later runs apply new migrations.
3. Read current state: Cloudflare (zone, Email Routing, sending domain, Access policy) and our API (domains, mailboxes, people, access).
4. Print the difference. `plan` stops here.
5. Apply: enable Email Routing and its MX and SPF records, onboard the sending domain and its DKIM records, set the catch-all rule, update the Access policy, then upsert domains, mailboxes, people and access through an admin endpoint protected by a deploy token.

Removal rules:
- A mailbox removed from the config is archived, never deleted. The people who are still in the config keep reading it. Deleting mail needs an explicit `mailbox purge <address>` with confirmation.
- A domain removed from the config stops receiving (catch-all rule removed) and its mailboxes are archived. The domain row goes; the archived mailboxes and their mail stay.
- A person removed from the config loses access at once: their access rows are revoked first, in their own batch, and their open Access sessions are ended as far as the token allows.
- `mail.config.ts` needs at least one person. Domains and mailboxes may be empty.

Domains that already have mail set up: if the domain has MX records or Email Routing rules that we did not create, `deploy` stops and lists them. `--take-over` deletes exactly the records and rules that the plan showed, by id, and stops if new ones appeared while the person was confirming. The same flag replaces a Worker named `mailbox` that is not ours. Old mail from the previous provider is not imported in slice 1. (My call.)

Onboarding a sending domain is tried through the API. If it fails, `deploy` prints a warning with a direct link to the one dashboard step and goes on: receiving works without sending. The next `deploy` tries again. This is the only allowed exception to "no dashboard clicking".

### Error messages

| Situation | Message |
|---|---|
| Domain not on Cloudflare | `acme.dev is not a zone in this Cloudflare account. Add the domain to Cloudflare and point its nameservers there, then run deploy again.` |
| Token missing a zone permission | `The Cloudflare API token is missing a permission for acme.dev. It needs Zone > DNS > Edit, Zone > Email Routing Rules > Edit, Zone > Email Sending > Edit and Zone > Workers Routes > Edit. Update the token and run again.` |
| Token missing an account permission | `The Cloudflare API token cannot manage <what> in this account. Add the permission <permission> to the token and run deploy again.` (D1, R2, Workers, Access applications and service tokens) |
| Token cannot read the Access organization | `The Cloudflare API token cannot read the Access organization. Add the permission Account > Access: Organizations, Identity Providers, and Groups > Edit to the token and run deploy again.` |
| Token or account id not set | `Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID before running mailbox. Create a token in the Cloudflare dashboard under My Profile > API Tokens with these permissions: <the full list>.` |
| Account id wrong | `Cloudflare could not find the account (HTTP 404). Check CLOUDFLARE_ACCOUNT_ID.` |
| Existing mail setup | `acme.dev already has MX records pointing to <host> and 2 Email Routing rules. Deploying would move incoming mail to Mailbox and replace those rules. Run deploy with --take-over to continue.` (singular forms, and only the parts that apply) |
| Setup changed while confirming | `acme.dev changed while you were confirming: new MX records or routing rules appeared. Run deploy --take-over again to see and confirm them.` |
| Old MX records cannot be removed | `The Cloudflare API token cannot remove the old MX records of acme.dev. Add the permission Zone > DNS > Edit to the token and run deploy again.` |
| A Worker named mailbox that is not ours | `A Worker named mailbox already exists in this account and is not a Mailbox app. Deploying would replace it. Run deploy with --take-over to replace it, or rename that Worker.` |
| app.hostname changed | `A Mailbox app is already deployed at <old hostname>. Changing app.hostname moves the app; run deploy with --take-over to replace the Worker and set up <new hostname>.` |
| App not built (source checkout) | `The mailbox app has not been built yet. Run bun run build in the mailbox repository, then run <plan or deploy> again.` (the command the person ran) |
| App incomplete (installed package) | `The mailbox package is incomplete (missing <path>). Reinstall it and run <plan or deploy> again.` |
| Sending not onboarded (warning) | `Sending is not set up for acme.dev yet. Receiving works. Finish the step at https://dash.cloudflare.com/<account>/acme.dev/email/sending, then run deploy again.` |
| Not on Workers Paid (warning) | `Sending mail needs the Workers Paid plan ($5 a month). Upgrade the account in the Cloudflare dashboard, then run deploy again. Receiving works without it.` |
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
  1. `mailbox plan` lists the expected DNS, routing and mailbox changes. `mailbox deploy` applies them, and a second `plan` shows no changes.
  2. Send mail from Gmail to `hello@<domain>`. It appears in the UI within a minute, with attachments.
  3. Reply from the UI. It lands in the Gmail inbox, in the same thread, passing SPF and DKIM.
  4. Mail to an undeclared address bounces with `No such mailbox`.
  5. A person without access cannot see or send from a mailbox.
  6. Remove a mailbox from the config and deploy. Its mail is still there and readable for its people, archived, nothing can be sent from it, and new mail to it bounces.
  7. Check the UI on a phone-sized screen.

## Open questions for the Cloudflare spike

Collected while building. Each is answered on a spare domain before the first real deploy, and the answer goes back into this document.

1. Can one Worker both receive (`email()`) and send (`send_email`)?
2. What does the sending server see when `email()` throws? Does it retry? (Storage failures throw today.)
3. Can a sending domain be onboarded through the API, and does `GET /email/sending/subdomains` name the apex as the domain? If not, `OnboardSending` repeats on every plan and "a second plan shows no changes" fails.
4. Can bounce or delivery events be read through an API or binding?
5. Can Access applications and per-application policies be managed through the API as the CLI does it?
6. Does Access accept an allow policy with an empty include?
7. What SameSite value does `CF_Authorization` have by default, and does `same_site_cookie_attribute: 'lax'` take effect?
8. The real authserv-id of Email Routing's `Authentication-Results` header (the value for `AUTHENTICATION_HOST`). Does Cloudflare strip a sender-supplied header that names that id, or put its own above it? Send a forged one and inspect the raw message.
9. Does `send_email` accept `In-Reply-To` and `References`, `Uint8Array` attachment content, and what is the format of the returned `messageId`? What are the real error codes for the daily limit and the rate limit?
10. What is the longest `References` header `send_email` accepts?
11. The Email Routing MX host names; the token permissions that are actually needed (DNS read); what routing and catch-all reads return on a zone that never enabled Email Routing.
12. The real Cloudflare error codes for an invalid token and for a missing permission.
13. Does Workers static assets apply `_headers`? Check with `curl -I` after the first deploy.
14. Do the D1 FTS5 triggers run under `wrangler d1 migrations apply`, and survive an export and import?
15. Does the Workers Free CPU limit let `email()` hash and parse a 5 to 25 MiB message? The Workers Paid message says receiving works without it.
16. `PUT /access/apps/:app` has no partial form. Does it keep settings that are not in the body (for example identity providers chosen by hand), or reset them? Deploy sends the same body it creates the application with.
17. (Slice 2) Does Access let a service token through when it is in a second non-identity policy (`Mailbox apps`) beside the deploy token's own policy, and is `common_name` in its JWT the token's client id?
18. (Slice 2) How large an HTML body does `send_email` accept? The API takes up to 500 KB of HTML and 500 KB of text per message.
19. (Slice 3) Resend's real answers to `POST https://api.resend.com/emails`: the success body (`{ id }`), the error body (`{ statusCode, name, message }`), and which status a quota, a rate limit, an unverified domain and an invalid key give. The sender treats 4xx as definite, 429 as definite with the limit's reason, 5xx and network errors as uncertain. Does Resend send the `List-Unsubscribe` and `List-Unsubscribe-Post` headers we pass unchanged? What is its default rate limit per second (the scheduler pauses 600 ms between sends)?
20. (Slice 3) Does an Access application on `mail.acme.dev/u/*` with a `bypass` policy (`include: [{ everyone: {} }]`) win over the app's own application on `mail.acme.dev`, so recipients reach the unsubscribe page and its one-click POST without signing in, while every other path still needs Access? Does `GET /access/apps?domain=mail.acme.dev/u/*&exact=true` find it?
21. (Slice 3) Does `wrangler secret put RESEND_API_KEY --name mailbox` with the value on stdin (not a TTY) store the secret on the deployed Worker without a prompt, from an empty folder? Does the Worker see it as `env.RESEND_API_KEY` at once, also in the scheduled handler?
22. `PUT /access/apps/:app` with only the writable fields and no `policies`: does Cloudflare keep the policies that are attached (the people, deploy and apps policies), and does it accept the body without `id`, `aud` and timestamps?
23. Which claims does the Access JWT of a service token carry: is `common_name` the client id, is `email` absent or an empty string, and is there a `sub`? The Worker treats an empty `email` as none.
24. `PUT /access/apps/:app` without `scim_config`, `oauth_configuration` and `mfa_config`: does Cloudflare keep the SCIM, OAuth and MFA settings an application already has, or clear them? Deploy leaves them out because they hold secrets or a shape a read does not give back as written.

## Changes made while building

- MailDomain has one state, `active`: nothing ever wrote `pending`, and Cloudflare holds the DNS state.
- Archived mailboxes keep the access of people still in the config: otherwise "archived mailboxes keep their mail" meant nobody could read it.
- Drafts are shared and can be discarded: an abandoned compose otherwise left a permanent row for everyone.
- Drafts do not move their thread: a draft is not news for the other people in the mailbox.
- Replies go to the first `Reply-To` address: contact forms and lists send from a no-reply address.
- The UI says what "Sent" means: bounces are not shown, so "Sent" only means Cloudflare accepted it.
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
