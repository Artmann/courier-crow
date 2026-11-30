# Courier Crow

Courier Crow is a self-hosted shared inbox for your side projects, defined in TypeScript and running in your own Cloudflare account.

## What it is

You list your domains, mailboxes, people and apps in one file, `mail.config.ts`, and one command sets up receiving, sending, sign-in, storage and the web app. Your people read and answer mail in the browser, and your apps send transactional mail and timed series through it. It is not a mail server, so there is no IMAP, POP or SMTP.

Before you start, check "What you need before you start" below: a Cloudflare account on Workers Paid, Zero Trust, Bun and an API token.

```bash
mkdir my-mail && cd my-mail
bunx couriercrow init   # writes package.json, mail.config.ts, .gitignore and .env.example
bun install
bun run doctor          # checks the token, its permissions, the plan, Zero Trust and your domains
bun run plan            # shows what deploy would change
bun run deploy
```

The package installs a short command, `crow`, next to `couriercrow`. This README writes commands as `bunx couriercrow <command>` or as the package scripts (`bun run doctor`, `bun run plan`, `bun run deploy`), because `bunx crow` in a folder where Courier Crow is not installed downloads and runs an unrelated npm package named `crow`.

## Project status

Courier Crow is built and tested locally and in CI. It has never been deployed to a real Cloudflare account yet, so parts of it rest on Cloudflare's and Resend's documentation only. The open questions are listed in `docs/superpowers/specs/2026-11-23-mailbox-design.md`, under "Open questions for the Cloudflare spike".

**The packages are not on npm yet.** `bunx couriercrow init` and `bun add couriercrow` start working once `couriercrow`, `@couriercrow/client` and `@couriercrow/core` are published. Until then, use the steps under "From source". Everything after setup (`bun run doctor`, `bun run plan`, `bun run deploy`) is the same.

## What you need before you start

What it costs: Courier Crow needs the Workers Paid plan ($5 a month), for sending and for D1's query limits. Cloudflare's D1 limits page allows 50 database queries in one Worker invocation on the Free plan and 1,000 on Workers Paid. Courier Crow keeps every invocation under 800, but the daily clean-up run, a deploy with many changes and a received message with about 40 attachments or more need more than 50, so they fail on the Free plan. Receiving with Cloudflare Email Routing costs nothing extra. The Workers Paid plan includes a sending quota (3,000 messages a month when this was written; check Cloudflare's pricing page), and messages past it are billed by Cloudflare. Cloudflare Access, which handles sign-in, is free for up to 50 people. D1 and R2 storage fit in the included amounts for a few mailboxes.

You need:

- A Cloudflare account, and every domain you want mail for added to it as a zone that uses Cloudflare's nameservers.
- The Workers Paid plan on that account, for sending and for D1's query limits (see above).
- Zero Trust set up once in that account (see below). Sign-in to the app goes through it.
- [Bun](https://bun.sh) 1.4.0 or later. The `crow` command runs on Bun; your apps can use `@couriercrow/client` anywhere `fetch` works.
- A Cloudflare API token and your account id (below).

`crow doctor` checks all of these and says what to do about each one that is missing.

### Set up Zero Trust

These steps follow Cloudflare's documentation; we have not yet checked them against a real account.

1. In the Cloudflare dashboard, open Zero Trust. The first time, it asks for a team name and a plan. Choose any team name (it becomes `<team>.cloudflareaccess.com`) and the Free plan, which covers up to 50 people.
2. A new Zero Trust organization only lets members of your Cloudflare account sign in: Cloudflare adds its own identity provider to it, limited to account members. For anyone else, such as collaborators, add the One-time PIN login method once: Zero Trust > Integrations > Identity providers > Add new > One-time PIN. Access then mails a code to the address someone enters, and lets them in if that address is listed under `people`.

### Create the API token

`crow init` and `crow doctor` print a link that opens Cloudflare's "create token" page with most of the permissions below already chosen. The link preselects seven permissions. Add these three by hand before creating the token: Access: Service Tokens (Edit), Email Routing Rules (Edit), Email Sending (Edit). Cloudflare documents no link key for those three. Check the form against this list either way.

Doctor reads one thing in each area to see that the token reaches it. A read works with Read as well as with Edit, so doctor cannot tell them apart: its lines say `can reach <area> (doctor cannot tell Read from Edit; deploy needs Edit)`. Make sure every permission is Edit.

1. In the Cloudflare dashboard, open My Profile > API Tokens and choose Create Token (or open the link).
2. Choose Create Custom Token. Give it a name such as `courier-crow`.
3. Under Permissions, add one row for each of these (the first part is the type, then the permission, then the level):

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

4. Under Account Resources, include your account. Under Zone Resources, include every domain in your config and the domain of the app's hostname (or all zones of the account).
5. Choose Continue to summary, then Create Token, and copy the token. Cloudflare shows it only once.
6. Copy your account id too. The dashboard shows it on the overview page of any domain, under API.

The CLI reads both from the environment, as `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.

## Set up

### 1. Start a config folder

Keep your config in its own folder or repository:

```bash
mkdir my-mail && cd my-mail
git init
bunx couriercrow init
bun install
```

`crow init` asks for a domain, a mailbox on it, the app's hostname (`mail.<domain>` when you press Enter), your name and your email. It checks each answer with the config's own rules as you give it, and asks again with the reason when one does not pass. Without a terminal, pass them as `--domain`, `--mailbox`, `--hostname`, `--name` and `--email`. It writes four files and never overwrites one:

- `package.json`, with `couriercrow` as a dependency and the scripts `doctor`, `plan` and `deploy`;
- `mail.config.ts`, a commented config with your answers;
- `.gitignore`, which keeps `node_modules`, the deploy credentials (`.courier-crow/`) and your token (`.env`) out of git;
- `.env.example`, the two Cloudflare variables.

It ends with the next steps, including the token link. In a folder that has a `mail.config.ts` it says `mail.config.ts already exists here. Nothing was changed.`

Until the packages are on npm, set up the folder with the steps under "From source" instead.

### 2. Set the token

Copy `.env.example` to `.env` and fill in both values. Bun reads `.env` in the folder you run a command from:

```bash
CLOUDFLARE_ACCOUNT_ID=...
CLOUDFLARE_API_TOKEN=...
```

Exporting the two variables in your shell works too.

### 3. Check the setup

```bash
bun run doctor   # or: bunx couriercrow doctor
```

Doctor changes nothing. It prints one line per check, `✓` for a pass, `✗` for a problem it knows about with what to do about it, `?` for something it could not tell (Cloudflare did not answer, or answered in a way doctor does not recognise) with what to check by hand, `!` for something to look at and `-` for what it could not check yet: Bun, the two variables, `mail.config.ts`, the app bundle, the token, each permission of the token (one harmless read per area; the zone permissions in the zone of every domain and of the app's hostname), the Workers Paid plan, Zero Trust and a sign-in method, each domain (a zone in this account, mail set up elsewhere), the app's hostname, the version of the deployed app and `RESEND_API_KEY` when an app has series. It exits with 1 when a line is `✗`; a `?` line never does. Reading the plan needs the permission `Account > Billing > Read`, and Cloudflare documents no answer that proves an account is on the Free plan, so the plan line is a `✓` or a `?`, never a `✗`.

`crow deploy` runs the same Cloudflare checks first and stops, before it changes anything, with the `✗` lines. It prints the `?` lines as warnings and goes on. `crow deploy --skip-checks` leaves the checks out and says `Skipped the checks. Run bunx couriercrow doctor to see them.`

### 4. Write mail.config.ts

`crow init` wrote a start. A fuller example:

```ts
// mail.config.ts
import { defineMail } from 'couriercrow'

export default defineMail({
  // Where the web app lives. It must be on a domain in your Cloudflare
  // account. Deploy gives the app this hostname and puts Cloudflare Access in
  // front of it.
  app: { hostname: 'mail.acme.dev' },

  // The domains you receive and send mail for. Each one must be a zone in
  // your Cloudflare account that uses Cloudflare's nameservers.
  domains: {
    'acme.dev': {
      // One entry per address: billing is billing@acme.dev. Names use lower-
      // case letters, digits, dots, dashes or underscores. Each mailbox lists
      // the people who can read it and send from it. Everyone in a mailbox
      // sees the same mail and the same drafts.
      mailboxes: {
        billing: { people: ['chris'] },
        hello: { people: ['chris', 'sam'] }
      }
    }
  },

  // Everyone who can sign in. A person signs in with this email address.
  // The name is the sender name on the mail they send. There must be at
  // least one person.
  people: {
    chris: { email: 'chris@example.com', name: 'Chris' },
    sam: { email: 'sam@example.com', name: 'Sam' }
  }
})
```

### Make it yours

`app.branding` gives the web app your name and accent colour, in the title, the header and the unread count, and on buttons and links in the light and the dark theme:

```ts
app: {
  branding: { accentColor: '#0f766e', name: 'Acme Mail' },
  hostname: 'mail.acme.dev'
},
```

The name is at most 40 characters. The colour is a hex colour that must stand out against the backgrounds of both themes (a contrast of at least 3:1); otherwise the config says so, for example `app.branding.accentColor "#fff" is hard to read on a light background. Pick a darker colour.` Text in the accent colour (a selected mailbox or tab, links) is made a little lighter in the dark theme or darker in the light one where it needs to be, so it reads at 4.5:1 on its tinted background. Without `branding` the app is called Courier Crow and keeps its own blue. A change to the branding alone deploys the app again.

## From source

This is the way to set up a config folder until the packages are on npm, and the way to work on Courier Crow itself. It builds the app from this repository and links the `crow` command into your config folder:

```bash
git clone https://github.com/Artmann/courier-crow
cd courier-crow
bun install
bun run build
cd packages/core && bun run build && cd ../..
cd packages/cli && bun link && cd ../..
cd ..
mkdir my-mail && cd my-mail
git init
bun ../courier-crow/packages/cli/bin/crow.js init
bun link --save couriercrow
bunx couriercrow --version
```

- `bun run build` builds the web app, the API Worker and the bundle that `deploy` uploads (`packages/cli/bundle`). `bun run build` in `packages/core` writes the type declarations editors read. Run both again after you pull changes.
- `bun link` registers the command line of this checkout; `bun link --save couriercrow` points the `couriercrow` dependency that `init` wrote at it, and puts `crow` into `node_modules/.bin`.
- Then go on with "Set the token" above. For an app that sends, link the client the same way: `bun run build` and `bun link` in `packages/client`, then `bun link --save @couriercrow/client` in the app.

## First deploy

### See the plan

```bash
bun run plan   # or: bunx couriercrow plan
```

`plan` reads your config, your Cloudflare account and the running app, and prints what `deploy` would change. Nothing is changed. Lines start with:

- `+` something is created or added,
- `-` something is removed, stopped or archived,
- `~` something that exists is changed, used or replaced.

On a first run you see an App section (the database, the bucket, the Access application and the app itself), a section per domain (Email Routing, the catch-all rule that sends all mail to the app, sending), the people and mailboxes, and the people allowed through Access.

The CLI looks for `mail.config.ts` in the current folder. Pass `--config <path>` to use another file.

### Deploy

```bash
bun run deploy   # or: bunx couriercrow deploy
```

Deploy shows the plan, asks `Apply these changes? (yes/no)` and applies it. `--yes` skips the question; without a terminal it is required. Every step can be run again after a failure: steps that are done are found and skipped.

The first deploy creates, in your account:

- a D1 database `courier-crow` and an R2 bucket `courier-crow`, which hold all mail;
- a Cloudflare Access application on `app.hostname`, with a policy that allows exactly your people and a service token the CLI uses to reach the app;
- a Worker `courier-crow` on `app.hostname` that serves the web app and its API and receives mail. Every 5 minutes it sends the series steps that are due. Once a day, at 03:00 UTC, it deletes uploads that no draft used for 24 hours and the stored content of app mail and of ended series enrolments after 30 days, removes what unsaved series enrolments and unsaved messages left behind, finishes enrolments with no step left, and finishes the save of any message that stopped halfway (more than an hour ago), so its conversation, its counts and its contact are right. Each job does a bounded amount per day;
- for each domain: Email Routing with its MX and SPF records, a catch-all rule that sends all mail to the Worker, and the sending setup with its DKIM records;
- your domains, mailboxes and people in the app.

How long it takes:

- A new hostname can take a few minutes before it answers. If deploy says the app is not answering yet, wait and run deploy again.
- Sending can take 5 to 15 minutes after it is set up, while DNS changes spread. Deploy says so when it sets it up.

Warnings do not stop the deploy:

- `Sending is not set up for acme.dev yet. Receiving works. ...` Cloudflare did not accept the sending setup through the API. Open the link in the message, finish the step in the dashboard, and run deploy again.
- `Could not end <email>'s open sessions ...` A person you removed lost access to mail at once, but stays signed in until their session ends.

Courier Crow needs the Workers Paid plan (see "What you need before you start"); it is not a warning to live with. On another plan, deploy says `Sending mail needs the Workers Paid plan ($5 a month). ...` when it sets up sending. Upgrade the account and run deploy again: until then mail is received, but sending, the daily clean-up and messages with many attachments fail.

### Sign in for the first time

Open `https://<app.hostname>`. Access asks who you are before the app loads, with the login methods set up in Zero Trust. Members of your Cloudflare account can sign in at once. Everyone else needs the One-time PIN method from "Set up Zero Trust" above; without it, Access has no way to let them in. Like that section, this follows Cloudflare's documentation and is not yet checked against a real account.

### The .courier-crow folder

Deploy writes `.courier-crow/credentials.json` next to `mail.config.ts`. It holds the Access service token that lets the CLI talk to the app. Deploy adds `.courier-crow/` to the `.gitignore` in that folder. Never commit it: anyone with the token can change who has access. If it is lost, the next deploy creates a new token.

In a folder without `.courier-crow/`, for example a fresh clone of your config repository, `plan` cannot read the running app. It shows everything as new, as for a first deploy: the App section and every domain, mailbox and person. `deploy` then says `Created new deploy credentials because .courier-crow/credentials.json was missing.`, deploys the app again, plans again with the app's real state, and shows that plan and asks again before it changes mail, people or apps.

`.courier-crow/build/wrangler.json` is the Worker config deploy fills in; it is written again on every deploy.

## Daily use

Open `https://<app.hostname>` in a browser.

### Signing in

Cloudflare Access asks who you are before the app loads, with the login methods set up in Zero Trust (see "Set up Zero Trust"). Sessions last a month. When a session ends, the app reloads and Access asks again.

If you sign in with an email that is not in the config, the app says `<email> is not listed under people in mail.config.ts. Ask the owner to add you.`

### Mailboxes

The left column (a menu at the top on a phone) lists your mailboxes by domain, with the number of unread conversations. An archived mailbox is marked Archived. The browser tab shows the unread count too.

### Reading

The middle column lists the conversations of the mailbox, newest first, with Inbox, Unread and Archived tabs and a search box. Open a conversation to read it. Each message shows its sender and time; Details shows From, To, Cc, the date and the SPF, DKIM and DMARC results. Attachments are listed under the message with their size and can be downloaded. HTML mail is shown in a sandbox; images from the internet stay blocked until you choose Show images. A conversation has Archive (or Move to inbox) and Mark unread.

### Replying and writing

Reply opens a form under the conversation, addressed to the sender (or to the message's Reply-To address when it has one). Compose writes a new message; choose the mailbox it is sent from in From. You can attach files with Attach files or by dropping them on the form, up to 18 MiB of files in total (Cloudflare counts attachments at their encoded size, which is about a third larger).

### Drafts

What you type is saved as a draft as you go. Drafts are shared: everyone in the mailbox sees them in the conversation, can open them with Edit draft, send them or discard them. The person who presses Send is the sender. Close keeps the draft; Discard deletes it, after asking when it has text or an attachment. If a save fails, the app keeps your text in the browser tab and offers Reopen draft and Discard. A tab keeps up to 10 such drafts and, apart from them, up to 10 contact notes.

### What Sent means

After Send, the app says `Sent. Cloudflare accepted it for delivery. If it bounces, the bounce is not shown here.` A sent message carries a Sent label. It means Cloudflare took the message; it does not mean it arrived. Bounces go to Cloudflare, not to the mailbox.

### Failed and uncertain sends

A send that Cloudflare refused is shown in the conversation with the reason and a Retry button. A send whose outcome is unknown (a timeout, a network error) says `We could not confirm that the message to <address> was sent. Check with the recipient before sending it again.` and offers Send again, which asks first, because the message may arrive twice.

A message that stays at Sending… for more than 5 minutes shows `This message has been sending for a while. It may or may not have been sent.` with Stop waiting. That marks it as failed and uncertain, so you can check with the recipient and send it again.

### Archived mailboxes

A mailbox you remove from the config is archived: its mail stays and its people can still read it, but nothing can be written, sent or discarded in it, and new mail to it bounces.

## Changing things

Edit `mail.config.ts`, run `bun run plan` to check, then `bun run deploy`.

- Add a mailbox: add it under its domain with its people.
- Add a person: add them under `people` and to the mailboxes they should read. Deploy adds their email to the Access policy.
- Remove a person: remove them from `people` and from every mailbox. They lose access to mail first, before anything else changes, and their open sessions are ended as far as the token allows.
- Add a domain: add the zone to Cloudflare first, then add the domain and its mailboxes to the config. Deploy sets up receiving and sending for it.
- Remove a mailbox: remove it from the config. It is archived, never deleted. Its mail stays readable for its people. Put it back in the config to restore it.
- Remove a domain: it stops receiving mail (the catch-all rule is removed) and its mailboxes are archived with their mail.
- A domain that already has mail set up elsewhere: if it has MX records or Email Routing rules that Courier Crow did not create, plan and deploy stop and list them. Run `bunx couriercrow deploy --take-over` to replace exactly the records and rules the plan shows; it stops if new ones appear while you confirm. Mail from the old provider is not imported.
- Move to a new hostname: change `app.hostname` and run `bunx couriercrow deploy --take-over`. Deploy sets up Access and the Worker on the new hostname, gives every app new credentials (`~ apps get new credentials (the app moves to <hostname>)`), and then removes what Courier Crow made for the old hostname: its Access application, its deploy service token and the `courier-crow app <name> <old hostname>` tokens. The plan lists each of them with a `-` line first. Access applications and tokens without Courier Crow's names are never touched. If a move stops halfway, the next `bunx couriercrow deploy` finishes it: once the app answers at the new hostname, deploy also plans to remove the deploy and app tokens and the `Courier Crow` Access applications that are named for another hostname, with the same `-` lines. `--take-over` also replaces a Worker named `courier-crow` that is not a Courier Crow app.

## Upgrading

```bash
bun update couriercrow
bun run plan
bun run deploy
```

`bun update` installs the new version of the command line, with the new app inside it. Read `CHANGELOG.md` for what changed. When the app changed, the plan shows `+ deploy the Courier Crow app to <hostname>`.

Deploy applies new database migrations with Wrangler first, then deploys the new Worker. The migrations are part of the app's build id, so a version that adds one is always deployed. Upgrading never loses mail:

- A migration that was released never changes. Every change to the database is a new file, `000N_<what>.sql`, applied once, in order.
- A migration works while the previous version of the app still runs: it adds tables and columns, and drops or renames something only in a later release that no longer uses it. So a deploy that stops between the migration and the Worker leaves a working app; run deploy again to finish.

## Deploying from CI

This works once couriercrow is published to npm. Until then a workflow cannot install it.

The same config can be deployed from your laptop and from CI. CI has no `.courier-crow/credentials.json`, so it takes the deploy credentials from two variables, which win over the file when both are set:

- `COURIER_CROW_DEPLOY_CLIENT_ID`
- `COURIER_CROW_DEPLOY_CLIENT_SECRET`

1. Deploy once from a terminal, so the deploy credentials exist.
2. Print them, once, and copy them into your CI's secrets:

   ```bash
   bunx couriercrow credentials show
   ```

   It asks you to type `show` first, and it refuses to run without a terminal.
3. Add `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` as secrets too, and commit `bun.lock` so CI installs the same versions.
4. `examples/github-action/deploy.yml` is a GitHub Actions workflow that runs `bun run plan` on pull requests and `bun run deploy --yes` on pushes to `main`. Copy it to `.github/workflows/` in your config repository. Its token can only read the repository, its actions are pinned to commit SHAs and Bun to one version, and a pull request from a fork never runs with your secrets (the file says how).

A run without a terminal never prints a secret and never makes new deploy credentials. When the credentials are missing or no longer valid, it stops before changing anything with `Deploy credentials are missing or no longer valid. Run bunx couriercrow deploy once from a terminal, then copy the values with bunx couriercrow credentials show into your CI secrets.` A new app gets its credentials from the next deploy you run in a terminal.

## Deleting mail

```bash
bunx couriercrow purge hello@acme.dev
```

Purge deletes an archived mailbox and all its mail for good: every message, attachment and draft, the stored files, and the mailbox itself. It cannot be undone. It works only on an archived mailbox (remove it from the config and deploy first), only in a terminal, and only after you type the address again. A large mailbox is deleted in parts and purge shows the progress. If purge stops halfway, run it again: it goes on where it stopped. While a purge is not finished, the mailbox cannot be restored. Deploy never deletes mail.

## Sending mail from your app

Apps can send mail such as sign-up confirmations, password resets and receipts through the same deployment. The templates stay in your app's code; Courier Crow sends what the app renders and keeps a log of it. Cloudflare's sending is for transactional mail only: do not send newsletters or marketing mail this way.

### Declare the app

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

### Deploy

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

### Send from the app

Install the client in the app with `bun add @couriercrow/client` (or npm, pnpm or yarn); until it is on npm, link it as described under "From source". It uses plain `fetch`, so it runs in Node, Bun, Workers and edge runtimes.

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

- `{ id, state: 'sent' }`: Cloudflare accepted the mail for delivery. Bounces are not reported.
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

### The log

People listed as `viewers` see the app under Sent by apps in the web app. The log lists what the app sent, newest first: time, recipient, subject, template and state (Sent, Failed, May have been sent, Sending…), with All and Failed filters and a search on recipient and subject. A message opens with its details, the notice of a failed send, and the HTML (sandboxed, images blocked until you choose Show images) and the plain text. The HTML and text are kept for 30 days; after that the message says `The content of this message is no longer stored.` The log rows are kept.

Removing an app from the config deletes its token, so it can no longer send. Its log rows are kept and show again if the app is added back under the same name.

### Rotate a secret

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

## Outreach

Courier Crow helps with mail you write by hand to people who have not written to you first. Nothing here sends mail on its own: every mail goes out when a person presses Send.

In the sidebar, the open mailbox has two pages under its name: **Contacts** and **Snippets**. Both are shared by everyone with access to the mailbox. In an archived mailbox they can be read but not changed.

### Snippets

A snippet is a saved piece of text, such as an opener or an answer you give often. Add, change and delete them on the **Snippets** page. A name is at most 60 characters and unique in the mailbox: `Intro` and `intro` are the same name, also for letters outside ASCII (`Éclair` and `éclair`), and so are `Follow up` and `Follow   up` (runs of spaces become one). Names are compared in Unicode's NFKC form, so an accented letter typed as one character or as a letter plus an accent is the same, and so are the `ﬁ` ligature and `fi`. The text is at most 10,000 characters.

In a mail, type `/` at the start of a line, or press the **Snippets** button under the text. A list opens; type to narrow it, move with the arrow keys, press Enter to insert the snippet and Escape to close the list. A `/` that opened the list is replaced by the snippet.

### Placeholders

A snippet can hold `{{firstName}}`, `{{name}}` and `{{myName}}`. They are filled in when the snippet is inserted: `{{name}}` with the name the first recipient's mail gave, `{{firstName}}` with the first word of it, `{{myName}}` with your name from `mail.config.ts`. Nothing is filled in later, at send time, so the text you see is the text that goes out.

When the snippet has `{{firstName}}` or `{{name}}` and Courier Crow knows no name for the first recipient (cold outreach), compose asks `What is their name?` under the text. The answer fills those placeholders in the snippet you inserted and is not stored anywhere; **Skip** leaves them as they are. A placeholder Courier Crow cannot fill, and any other `{{…}}`, stays as written and is highlighted, with `Fill in the highlighted parts before sending.` under the text. While any `{{…}}` is left, Send asks `This message still contains {{firstName}}. Send it anyway?`

### Contacts

The **Contacts** page lists every outside address the mailbox has sent mail to or received mail from, worked out from the stored mail: there is nothing to enter. The mailboxes of this deployment are not contacts, also with a `+tag` (`hello+x@acme.dev` is the mailbox `hello@acme.dev`), and an address stops being a contact once it is added as a mailbox. Outside addresses keep their tags: `kim+news@example.com` and `kim@example.com` are two contacts. Each contact shows the latest name their mail gave, a status, who wrote last and when, and how many mails went each way. Drafts and failed sends do not count.

A contact's page has the status, a note (at most 2,000 characters, saved two seconds after you stop typing, when you leave the field and when you leave the page; text that could not be saved comes back the next time you open the contact), who wrote first, the times of the first and the last mails, their threads, and **Write**, which opens a new mail to them. In a thread, an outside sender's status shows next to their name, with a link to their contact page.

### Statuses

A status is one of `No status`, `Contacted`, `Replied`, `Interested`, `Not interested` and `Customer`. You set it. One change is made for you: when mail arrives from someone whose status is `Contacted`, it becomes `Replied`. An automatic reply, such as an out-of-office message (`Auto-Submitted` with any value but `no`, or `Precedence: auto_reply`), does not count; it shows `Automatic reply` in the thread. List or bulk mail (`Precedence: bulk`, `junk` or `list` alone) shows `List mail` and does count, because a person can answer through a list. Courier Crow never changes any other status.

### Waiting for a reply

The filters at the top of the Contacts page are **All contacts**, **Waiting for reply**, **Wrote back** and one per status. **Waiting for reply** lists the contacts whose last mail was yours and is older than the number of days you choose (5 unless you change it): your follow-up list. **Wrote back** lists the people you wrote to first who have written back, whatever their status; the **Replied** filter lists the status. An automatic reply from someone, such as an out-of-office message, is not them writing back: it does not put them under **Wrote back**, and it does not take them off **Waiting for reply**. You can also search names and addresses. The filter and the search are part of the page's address, so you can bookmark them.

### Export

**Export CSV** downloads the contacts the page shows, with the same filter and search, as a CSV file in UTF-8 that spreadsheets open with accents intact. A cell that starts with `=`, `+`, `-` or `@` gets a `'` in front, so a spreadsheet does not run it as a formula. An export holds at most 10,000 contacts; a larger list asks you to narrow it first. The export is taken as of the moment it starts: mail that comes in while it downloads is not in it, so no contact is left out or listed twice.

### What is stored about people

For every outside address, Courier Crow keeps what the mail itself holds (the address and the name their mail gave) and what you add: the status and the note. Nothing else is collected about them. It stays until the mailbox is purged (`crow purge`), which removes the mail, the contacts, their statuses and notes, and the snippets of that mailbox.

To remove what you noted about one person, open their contact page, set the status to `No status` and clear the note. The mail with them stays, so they stay in the list; only purging the mailbox removes the mail.

When two people change the same note or snippet at once, the second save is refused with `Someone else changed this while you were editing. Reload to see their version, then make your change again.` Your text stays in the field so you can copy it before you reload. For a note, the message stays too, and nothing more is saved, also as you type on, until you reload the page.

### The volume notice

When a mailbox has written to 20 or more new addresses today (UTC), compose shows `This mailbox has written to <n> new people today. Cloudflare's mail sending is not meant for bulk cold mail; many of these in a day can get sending suspended.` Cloudflare's sending is for transactional and one-to-one mail, and an account that sends a lot of mail to people who never wrote first can lose sending for every mailbox. The notice does not stop you: you decide.

## Troubleshooting

| Message | What to do |
|---|---|
| `Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID before running crow. ...` | Set both, in the shell or in `.env` in the folder you run the command from. |
| `Cloudflare rejected the API token. ...` | The token is wrong or was deleted. Create a new one (see above). |
| `Cloudflare could not find the account (HTTP 404). Check CLOUDFLARE_ACCOUNT_ID.` | Copy the account id again from the dashboard. |
| `The Cloudflare API token is missing a permission for acme.dev. ...` | Add the zone permissions to the token, and make sure its Zone Resources include that domain. |
| `The Cloudflare API token cannot manage <what> in this account. Add the permission <permission> ...` | Edit the token and add the permission named in the message. |
| `The Cloudflare API token cannot read the Access organization. ...` | Add the Access organization permission. If it is there, set up Zero Trust once in the dashboard. |
| `acme.dev is not a zone in this Cloudflare account. ...` | Add the domain to Cloudflare and switch its nameservers to Cloudflare, or fix the name in the config. |
| `acme.dev already has MX records pointing to ... Run deploy with --take-over to continue.` | Mail for the domain goes somewhere else today. Run deploy with `--take-over` if Courier Crow should take it over. |
| `The Courier Crow app was deployed but is not answering at mail.acme.dev yet. ...` | DNS for a new hostname can take a few minutes. Wait and run deploy again. |
| `The Courier Crow app at mail.acme.dev rejected the deploy credentials. ...` | Delete `.courier-crow/credentials.json` and run deploy again; it creates new ones. |
| `No Access service token found in .courier-crow/credentials.json. Run deploy to create one.` | Purge or rotate-app-secret ran before the first deploy, or from a folder without `.courier-crow/`. Run it from the folder of your config, or run deploy first. |
| `Sending is not set up for acme.dev yet. Receiving works. ...` | Finish the sending step at the link in the message, then run deploy again. |
| `Sending mail needs the Workers Paid plan ($5 a month). ...` | Upgrade the account to Workers Paid, then run deploy again. Courier Crow needs that plan for D1's query limits too. |
| `The Courier Crow app has not been built yet. Run bun run build in the Courier Crow repository, then run plan again.` | You set up from source: run `bun run build` in the checkout. |
| `The couriercrow package is incomplete (missing <path>). ...` | Reinstall it with `bun add couriercrow`. |
| `Courier Crow needs Bun 1.4.0 or newer. You have <version>. Run bun upgrade.` | Run `bun upgrade`. |
| `Courier Crow's command line needs Bun. ...` | Install Bun from https://bun.sh and run the command with `bunx`. |
| `Cloudflare Zero Trust is not set up for this account. ...` | Open the Zero Trust dashboard, choose a team name (the free plan is enough), then run `bunx couriercrow doctor` again. |
| `Zero Trust has no One-time PIN. ...` or `Zero Trust lists no sign-in method. ...` | Members of your Cloudflare account can sign in without it. For anyone else, add One-time PIN under Zero Trust > Integrations > Identity providers > Add new > One-time PIN. |
| `mail.acme.dev is not under a domain in this Cloudflare account. ...` | Add the domain of the hostname to Cloudflare, or change `app.hostname`. |
| `Deploy credentials are missing or no longer valid. ...` | A run without a terminal (CI) cannot make deploy credentials. Deploy once from a terminal, then copy the values with `bunx couriercrow credentials show` into your CI secrets. |
| `App shop needs credentials. Run bunx couriercrow deploy from a terminal to create and see them.` | Run deploy in a terminal; it prints the app's values once. |
| `Set both COURIER_CROW_DEPLOY_CLIENT_ID and COURIER_CROW_DEPLOY_CLIENT_SECRET, or neither: ...` | Set the missing one, or remove the other. |
| `mail.config.ts already exists here. Nothing was changed.` | `crow init` only starts a new folder. Edit the config you have. |
| A config message such as `people.chris needs an email and a name.` | Fix the entry it names. Each line names one entry. |
| `Series need a mail provider that allows them. ...` | Add `series: { provider: 'resend' }` to the config, deploy, and run `bunx couriercrow set-secret RESEND_API_KEY`. |
| `Series for shop will not send until you run bunx couriercrow set-secret RESEND_API_KEY.` | Run `bunx couriercrow set-secret RESEND_API_KEY` and paste the Resend key. |
| `shop is not set up for series. ...` | Add `series: { from, postalAddress }` to the app and deploy. |
| `The Courier Crow app is not deployed yet, so it has nowhere to keep the key. ...` | Run deploy first, then set-secret. |
| A series step `failed` with Resend's message, for example that the domain is not verified | Fix it in Resend. The failed step is not sent again; later steps go out. |
| `Series are paused: <reason>. ...` on the app's Series tab | Fix what the reason names (the key, the domain in Resend, the quota). Nothing is lost: the steps go out once a mail is sent again. |
| `The unsubscribe page application covered more than /u/. Its open-to-everyone rule was removed. Run deploy again to recreate it.` | Someone widened the `<hostname>/u/*` Access application in Cloudflare. Delete that application, or set it back to `<hostname>/u/*` only, then run deploy again. While it covers more, deploy stops with `Cloudflare did not create the unsubscribe page as a path-only application ...` and opens nothing. |

## Known gaps

- Nothing has been run against a real Cloudflare account yet. The open questions are listed in `docs/superpowers/specs/2026-11-23-mailbox-design.md` under "Open questions for the Cloudflare spike".
- There is no spam filter.
- There are no notifications for new mail. The browser tab shows the unread count.
- Bounces are not shown. "Sent" means Cloudflare accepted the message for delivery. This holds for mail apps send too.
- Two parts of sending from apps are not checked against Cloudflare yet: that a service token in a second non-identity policy (`Courier Crow apps`) is let through, and how large an HTML body `send_email` takes. Both are on the spike list.
- The log of a removed app cannot be read until the app is added back under the same name.
- Series: there is no bounce or complaint handling from Resend yet. A bounced address keeps getting the next steps, and a spam complaint does not unsubscribe.
- Series: a step's content is fixed at enrolment. Cancel and enrol again with a new key to change it.
- Unsubscribe links appear in your Cloudflare Workers logs. A link can only unsubscribe its own address.
- Series: after you change `app.hostname`, the unsubscribe links in mail already sent point to the old hostname and stop working. Unsubscribing by mail (the `unsubscribe+…` address in the `List-Unsubscribe` header) still works.
- Series: Resend's answers, an Access bypass application on a path, and `wrangler secret put` against the deployed Worker are not checked against the real services yet. They are on the spike list.
- SPF, DKIM and DMARC show "Not checked" until `app.authenticationHost` is set in `mail.config.ts`: the host name Cloudflare's receiving servers write into the `Authentication-Results` header of received mail, which only the spike can tell. Set it, for example `app: { authenticationHost: 'mx.example.net', hostname: 'mail.acme.dev' }` with the real name, and run `bun run deploy`. The plan shows the change, and deploy passes it to the Worker as `AUTHENTICATION_HOST`.
- One Courier Crow app per Cloudflare account, deployed by one person at a time.
- The packages are not published to npm yet; set up from source as above until they are.
- The token link preselects seven of the ten permissions: Cloudflare documents no link key for Access: Service Tokens, Email Routing Rules and Email Sending. Add those by hand. The link also cannot preset your one account: Cloudflare documents only "all accounts" for it.
- A project on `moduleResolution: node` (TypeScript 5 and older) finds `couriercrow`, `@couriercrow/core` and `@couriercrow/client`, but not `@couriercrow/client/react`, and the config types there are `any`: Effect, which they are built from, publishes its types only through `exports`. Use `bundler`, `node16` or `nodenext`.
- Doctor cannot tell a permission at Read from one at Edit. Deploy needs Edit and fails later on a Read permission.
- Doctor reads the Workers plan only when the token has `Account > Billing > Read`, and it can only confirm Workers Paid: any other answer is a `?` line.

## Development

The repository is a Bun workspace:

- `packages/core` (`@couriercrow/core`): the config (`defineMail`), addresses, message states and the change planner, shared by the others.
- `apps/api`: the Cloudflare Worker: receiving, reading, sending, sign-in checks, the admin endpoints for the CLI, D1 and R2 storage.
- `apps/web`: the React web app.
- `packages/ui`: shared React components.
- `packages/cli` (`couriercrow`): the `crow` command (`init`, `doctor`, `plan`, `deploy`, `purge`, `rotate-app-secret`, `set-secret`, `credentials show`), with the built app in `bundle/` and `defineMail` re-exported.
- `packages/client` (`@couriercrow/client`): the library apps send transactional mail and series with. No Effect, plain `fetch`. Two entries: `.` (html and text, no React) and `./react` (React Email templates too).
- `examples/shop`: a small app that sends a React Email template with the client. It is type-checked with the rest, not run.
- `examples/github-action`: a workflow that plans and deploys a config repository.
- `scripts/`: the check for the old product name, the version script and `pack:check`.
- `docs/superpowers/specs/`: the design.

Inside the repository the packages read each other's TypeScript sources through the `@couriercrow/source` export condition, a name no outside tool matches; installed from npm, core and the client are read as built JavaScript and declarations from `dist/`.

Commands, from the repository root:

```bash
bun run check   # type check every package
bun run lint    # oxlint, with type-aware rules
bun run test    # every package's tests (bun test), and the check for the old product name
bun run build   # the web app, the Worker and packages/cli/bundle
bun run pack:check          # pack the three packages, check them, install and use them in an empty project
bun run release:check       # build, check, lint, test and pack:check, in that order
bun run version:set 0.2.0   # one version for the three packages (and bun.lock); the release workflow runs this
bun run --cwd apps/api schema:snapshot   # after adding a migration on purpose
```

The mail sanitiser has a test that runs in a real Chromium. It is not part of `bun run test`:

```bash
cd apps/web
bunx playwright install chromium   # once
bun run test:browser
```

There is no local setup that runs the web app against a working API today. `bun run --cwd apps/web dev` serves the web app and sends `/api` to `localhost:8787`, but the API refuses every request that does not come through Cloudflare Access with its variables set, so it cannot run on its own. The web app's tests run against a mocked API instead.

### Releasing

Releases are made by `.github/workflows/release.yml` with [Release Please](https://github.com/googleapis/release-please). Nobody runs `publish` by hand.

1. Commit to `main` with Conventional Commits. `fix:` makes a patch release and `feat:` a minor one. Before 1.0.0 a breaking change (`feat!:`) is a minor release too.
2. Release Please opens a pull request named `chore(main): release <version>` and keeps it up to date. It sets the version in the three packages and writes the section in `CHANGELOG.md`. The workflow adds a commit that sets the version in `bun.lock`.
3. Merge that pull request. The workflow tags `v<version>`, makes the GitHub release, runs `bun run release:check`, and publishes core, the client and the CLI, in that order.

GitHub does not start CI for pull requests that a workflow opens. To run CI on the release pull request, close it and open it again.

If publishing fails halfway, fix the cause and start the workflow by hand: Actions, Release, Run workflow. It publishes the version on `main` and skips the packages that already have it.

Publishing uses [npm trusted publishing](https://docs.npmjs.com/trusted-publishers), so there is no npm token. Each of the three packages has a trusted publisher on npmjs.com (package, Settings, Trusted publishing) with these values:

- Organization or user: `Artmann`
- Repository: `courier-crow`
- Workflow filename: `release.yml`
- Environment: empty
- Allowed actions: `npm publish`

The workflow packs with Bun, which writes the real version in place of `workspace:*`, and publishes the packed files with npm, because `bun publish` cannot use trusted publishing. Each package's `prepack` builds what it ships: `dist/` for core and the client, the app bundle for the CLI, which stops when a part of the bundle is missing.

## License

MIT. See [LICENSE](LICENSE).
