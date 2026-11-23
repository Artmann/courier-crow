# Mailbox: email for side projects, defined in code

## Context

Email is a recurring hurdle for side projects. Each project needs mailboxes, transactional mail and some outreach, and the usual answer is several paid services (Google Workspace per seat, a transactional provider, a mailbox API). The goal is a TypeScript library, in the style of SST or Alchemy, where one repo declares domains, mailboxes, people, templates and sequences, and a `deploy` command makes it real in the owner's own Cloudflare account for about $5 a month.

This document is the design for the whole product and the scope for the first slice. It has not been built yet. The repo today is a bare `bun init` (`index.ts`, `package.json`, `tsconfig.json`, `AGENTS.md`).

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

1. **Foundation and mailboxes** (this plan).
2. **Transactional:** templates in code (React Email), send API, typed client (`mail.send('reset-password', { to, data })`), delivery log.
3. **Series:** timed sequences on Cloudflare Workflows, `mail.track(user, 'signed-up')`, unsubscribe, optional second provider (Resend or SES) per domain.
4. **Outreach helpers:** saved snippets, record of who was contacted.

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

- **MailDomain**: a domain we receive and send for. States: `pending` (DNS not verified), `active`.
- **Mailbox**: an address on a domain (`hello@acme.dev`). States: `active`, `archived`. Archived mailboxes keep their mail and reject new mail.
- **Person**: someone who can sign in, identified by their personal email.
- **MailboxAccess**: a person may open a mailbox.
- **Thread**: messages grouped by `Message-ID`, `In-Reply-To` and `References`. Has `read`/`unread` and `open`/`archived` per mailbox.
- **Message**: a discriminated union. `ReceivedMessage` | `Draft` | `QueuedMessage` | `SentMessage` | `FailedMessage` (with the reason). Only a `Draft` can be sent. Only a `FailedMessage` can be retried.
- **Attachment**: metadata in D1, bytes in R2.

Addresses, domain names and ids are branded types built with Effect Schema.

### Receiving mail (`apps/api`)

1. Email Routing has one catch-all rule per domain that sends to the API Worker's `email()` handler.
2. The handler looks up the recipient, ignoring case and any `+tag` part. Unknown or archived mailbox: `setReject('No such mailbox: <address>')` so the sender gets a bounce. Cloudflare picks the SMTP code. A message addressed to two of our mailboxes arrives once per recipient and is stored in each.
3. Store the raw message in R2 first, then parse it (postal-mime) and write the message, thread and attachment rows to D1. If parsing fails, keep the raw message and store a row marked unparsed so the UI can still show it and offer the raw download.
4. If storing in R2 fails, the sending server must be told to retry. Whether a thrown error does this is not documented, so it is tested in the spike (see Build order) before the handler is written.

SPF, DKIM and DMARC results from the headers are stored and shown on the message. There is no spam filter in slice 1. This is a known gap.

### Sending mail

Compose and reply create a `Draft`, then send through the `send_email` binding. The sender is an Effect service (`MailSender`) with one Cloudflare implementation, so slice 3 can add another. Outbound messages set `In-Reply-To` and `References` so threads hold together on the other side. We store the `messageId` that `send()` returns and thread on it. The From address must be a mailbox the person has access to, and the display name is the person's name.

Bounces that arrive after sending: if Cloudflare exposes delivery events through an API or binding, a `SentMessage` that bounces becomes a `FailedMessage` with the reason. If it does not, this is a known gap in slice 1 and the UI says "Sent" means "accepted by Cloudflare". (My call. The spike finds out which.)

### Sign-in and access

Cloudflare Access sits in front of the web UI and API. It is free for up to 50 users and means we write no password or session code. The API verifies the Access JWT, maps its email to a `Person`, and checks `MailboxAccess` on every request. `deploy` syncs the list of allowed emails to the Access policy. (My call. The alternative is our own magic-link sign-in, which is more code to get right.)

The web UI and the API are served from one hostname (`app.hostname` in the config) so there is one Access application and no CORS. The Access session is set long (a month) and the UI sends the reader to sign in again when a request comes back as a login redirect. The CLI's admin endpoint is reached with an Access service token.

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

Screens: mailbox switcher, thread list (unread, archived filter, search), thread view with attachments, compose and reply. Search uses D1 full-text search over subject, sender and body text. HTML mail is shown in a sandboxed iframe with remote images blocked until the reader allows them.

### `mailbox plan` and `mailbox deploy` (`packages/cli`)

1. Load and validate `mail.config.ts` with Effect Schema.
2. Deploy the app with Wrangler if it is missing or the library version changed. The CLI package ships the prebuilt bundles and Wrangler config. On first run the CLI creates the D1 database and R2 bucket, runs migrations, and creates the Access application and service token. Later runs apply new migrations.
3. Read current state: Cloudflare (zone, Email Routing, sending domain, Access policy) and our API (domains, mailboxes, people, access).
4. Print the difference. `plan` stops here.
5. Apply: enable Email Routing and its MX and SPF records, onboard the sending domain and its DKIM records, set the catch-all rule, update the Access policy, then upsert domains, mailboxes, people and access through an admin endpoint protected by a deploy token.

Removal rules:
- A mailbox removed from the config is archived, never deleted. Deleting mail needs an explicit `mailbox purge <address>` with confirmation.
- A domain removed from the config stops receiving (routing rule removed) and its mailboxes are archived.
- A person removed from the config loses access at once.

Domains that already have mail set up: if the domain has MX records or Email Routing rules that we did not create, `deploy` stops and lists them. `--take-over` replaces them. Old mail from the previous provider is not imported in slice 1. (My call.)

If onboarding a sending domain cannot be done through the API, `deploy` prints the one dashboard step with a direct link and waits until the domain verifies. This is the only allowed exception to "no dashboard clicking".

### Error messages

| Situation | Message |
|---|---|
| Domain not on Cloudflare | `acme.dev is not a zone in this Cloudflare account. Add the domain to Cloudflare and point its nameservers there, then run deploy again.` |
| Token missing scope | `The Cloudflare API token cannot edit Email Routing for acme.dev. Create a token with Zone > Email Routing Rules > Edit and Email Sending > Edit, and set CLOUDFLARE_API_TOKEN.` |
| Existing mail setup | `acme.dev already has MX records pointing to <host> and 2 Email Routing rules. Deploying would move incoming mail to Mailbox and replace those rules. Run deploy with --take-over to continue.` |
| Too many recipients | `This message has 62 recipients. The limit is 50. Remove some recipients or send it in two parts.` |
| Daily sending quota reached | `Cloudflare's daily sending limit for this account is reached. The message is saved under Failed. Retry tomorrow, or ask Cloudflare to raise the limit.` |
| Unknown person in mailbox | `Mailbox hello@acme.dev lists "sam", but there is no person named "sam" under people. Add them or remove the name.` |
| Not on Workers Paid | `Sending mail needs the Workers Paid plan ($5 a month). Upgrade the account in the Cloudflare dashboard, then run deploy again. Receiving works without it.` |
| Send from mailbox without access | `You do not have access to billing@acme.dev. Ask the owner to add you to that mailbox in mail.config.ts.` |
| Attachment too large | `This message is 31 MiB. The limit is 25 MiB. Remove an attachment or share a link instead.` |
| Send failed | `The message to sam@lee.co was not sent: <provider reason>. It is saved under Failed. Open it and choose Retry.` |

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
  6. Remove a mailbox from the config and deploy. Its mail is still there, archived, and new mail to it bounces.
  7. Check the UI on a phone-sized screen.
