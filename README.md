# Mailbox

Email for side projects, defined in TypeScript, running on your own Cloudflare account.

You list your domains, mailboxes and the people who may read them in one file, `mail.config.ts`. `mailbox deploy` sets up Cloudflare Email Routing, sending, Cloudflare Access, a D1 database, an R2 bucket and a Worker that serves the mailbox web app and its API. Everyone on the list signs in through Cloudflare Access and reads, replies and writes mail in the browser, on a phone or a desktop.

It is meant for a few people and their side projects, for about the price of the Workers Paid plan ($5 a month). It is not a mail server: there is no IMAP, POP or SMTP access for mail apps.

## The config

```ts
// mail.config.ts
export default {
  app: { hostname: 'mail.acme.dev' },
  domains: {
    'acme.dev': {
      mailboxes: {
        billing: { people: ['chris'] },
        hello: { people: ['chris', 'sam'] }
      }
    }
  },
  people: {
    chris: { email: 'chris@example.com', name: 'Chris' },
    sam: { email: 'sam@example.com', name: 'Sam' }
  }
}
```

- `app.hostname` is where the web app lives. It must be on a domain in your Cloudflare account.
- Each domain must be a zone in your Cloudflare account, using Cloudflare's nameservers.
- A person signs in with their own email address. There must be at least one person.
- A mailbox lists the people who can read it and send from it. Everyone in a mailbox sees the same mail and the same drafts.

If the config can resolve `@mailbox/core`, you can wrap it in `defineMail({ ... })` from that package to get type checking.

## Build

Mailbox is a Bun workspace. Install and build once, and again after you pull changes:

```bash
bun install
bun run build
```

`bun run build` builds the web app, the Worker and the bundle that `deploy` uploads (`packages/cli/bundle`). Run the checks with `bun run check`, `bun run lint` and `bun run test`.

## The Cloudflare token

Set two variables before you run the CLI:

```bash
export CLOUDFLARE_ACCOUNT_ID=...
export CLOUDFLARE_API_TOKEN=...
```

Create the token in the Cloudflare dashboard under My Profile > API Tokens, with these permissions:

- `Account > D1 > Edit`
- `Account > Workers R2 Storage > Edit`
- `Account > Workers Scripts > Edit`
- `Account > Access: Apps and Policies > Edit`
- `Account > Access: Service Tokens > Edit`
- `Account > Access: Organizations, Identity Providers, and Groups > Edit`
- `Zone > Workers Routes > Edit`
- `Zone > DNS > Edit`
- `Zone > Email Routing Rules > Edit`
- `Zone > Email Sending > Edit`

The zone permissions are needed for every domain in the config and for the domain of `app.hostname`. Sending needs the Workers Paid plan; receiving works without it.

## Commands

Run the CLI from the folder that holds `mail.config.ts`, or pass `--config <path>`:

```bash
bun <path to this repository>/packages/cli/src/bin.ts plan
bun <path to this repository>/packages/cli/src/bin.ts deploy
bun <path to this repository>/packages/cli/src/bin.ts purge hello@acme.dev
```

Bun reads `bunfig.toml` and `.env` from the folder you run it in, not from this repository. Keep that in mind if that folder has its own.

### `mailbox plan`

Shows what `deploy` would change: the app, DNS and Email Routing, sending, the Access policy, and the domains, mailboxes, people and access in the app. Nothing is changed.

### `mailbox deploy`

Shows the plan, asks `Apply these changes? (yes/no)`, and applies it. `--yes` skips the question; without a terminal it is required. Every step can be run again after a failure: steps that are done are found and skipped.

- The first deploy creates the database, the bucket, the Access application with a policy that allows exactly your people, and a service token the CLI uses to reach the app. It deploys the Worker when it is missing or when the build changed.
- A mailbox removed from the config is archived, never deleted. Its people can still read its mail; nothing can be sent from it, and new mail to it bounces. Put it back in the config to restore it.
- A domain removed from the config stops receiving mail and its mailboxes are archived.
- A person removed from the config loses access first, before anything else changes, and their open sessions are ended as far as the token allows.
- If setting up sending fails, deploy prints a warning with a link to the one step in the Cloudflare dashboard and goes on. Receiving works meanwhile. Run deploy again afterwards.

`--take-over` is for a domain that already has mail set up elsewhere: MX records or Email Routing rules that Mailbox did not create. Without it, deploy stops and lists them. With it, the plan lists them by id and deploy deletes exactly those, then routes the domain's mail to Mailbox. Mail from the old provider is not imported. The same flag replaces a Worker named `mailbox` that is not a Mailbox app, and moves the app when you change `app.hostname`.

### `mailbox purge <address>`

Deletes an archived mailbox and all its mail for good. It only works on an archived mailbox, only in a terminal, and only after you type the address again. Deploy never deletes mail.

## Where things are stored

- `.mailbox/credentials.json`, next to `mail.config.ts`: the service token the CLI uses to reach the app. Deploy adds `.mailbox/` to the `.gitignore` next to the config. Keep it out of version control. If it is lost, deploy creates a new token.
- `.mailbox/build/wrangler.json`: the Worker config that deploy fills in. It is rewritten on every deploy.
- Mail: the raw messages and attachments in the R2 bucket `mailbox`, everything else in the D1 database `mailbox`, both in your account.

## Known gaps

- Nothing has been run against a real Cloudflare account yet. The open questions are listed in `docs/superpowers/specs/2026-11-23-mailbox-design.md` under "Open questions for the Cloudflare spike".
- No spam filter.
- No notifications for new mail. The browser tab shows the unread count.
- Bounces are not shown. "Sent" means Cloudflare accepted the message for delivery.
- A send that stops between Cloudflare accepting the message and the app saving the result stays at "Sending…" and cannot be retried.
- SPF, DKIM and DMARC show "Not checked" until the receiving host name is known and set.
- One Mailbox app per Cloudflare account, deployed by one person at a time.
