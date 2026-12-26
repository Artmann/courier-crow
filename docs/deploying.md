# Deploying and changing things

The [README](../README.md) gets you from nothing to a running inbox. This page explains what each command does and how to change, upgrade and automate a deployment.

## What doctor checks

Doctor changes nothing. It prints one line per check, `✓` for a pass, `✗` for a problem it knows about with what to do about it, `?` for something it could not tell (Cloudflare did not answer, or answered in a way doctor does not recognise) with what to check by hand, `!` for something to look at and `-` for what it could not check yet: Bun, the two variables, `mail.config.ts`, the app bundle, the token, each permission of the token (one harmless read per area; the zone permissions in the zone of every domain and of the app's hostname), the Workers Paid plan, Zero Trust and a sign-in method, each domain (a zone in this account, mail set up elsewhere), the app's hostname, the version of the deployed app and `RESEND_API_KEY` when an app has series. It exits with 1 when a line is `✗`; a `?` line never does. Reading the plan needs the permission `Account > Billing > Read`, and Cloudflare documents no answer that proves an account is on the Free plan, so the plan line is a `✓` or a `?`, never a `✗`.

`bunx couriercrow deploy` runs the same Cloudflare checks first and stops, before it changes anything, with the `✗` lines. It prints the `?` lines as warnings and goes on. `bunx couriercrow deploy --skip-checks` leaves the checks out and says `Skipped the checks. Run bunx couriercrow doctor to see them.`

## Change the name and colour

`app.branding` gives the web app your name and accent colour, in the title and the unread count of the browser tab, and on buttons and links in the light and the dark theme:

```ts
app: {
  branding: { accentColor: '#0f766e', name: 'Acme Mail' },
  hostname: 'mail.acme.dev'
},
```

The name is at most 40 characters. The colour is a hex colour that must stand out against the backgrounds of both themes (a contrast of at least 3:1); otherwise the config says so, for example `app.branding.accentColor "#fff" is hard to read on a light background. Pick a darker colour.` Text in the accent colour (a selected tab, links, the unread mark) is made a little lighter in the dark theme or darker in the light one where it needs to be, so it reads at 4.5:1 on its tinted background. Without `branding` the app is called Courier Crow and keeps its own blue. A change to the branding alone deploys the app again.

## See the plan

```bash
bun run plan   # or: bunx couriercrow plan
```

`plan` reads your config, your Cloudflare account and the running app, and prints what `deploy` would change. Nothing is changed. Lines start with:

- `+` something is created or added,
- `-` something is removed, stopped or archived,
- `~` something that exists is changed, used or replaced.

On a first run you see an App section (the database, the bucket, the Access application and the app itself), a section per domain (Email Routing, the catch-all rule that sends all mail to the app, sending), the people and mailboxes, and the people allowed through Access.

The CLI looks for `mail.config.ts` in the current folder. Pass `--config <path>` to use another file.

## Deploy

```bash
bun run deploy   # or: bunx couriercrow deploy
```

Deploy shows the plan, asks `Apply these changes? (yes/no)` and applies it. `--yes` skips the question; without a terminal it is required. Every step can be run again after a failure: steps that are done are found and skipped.

The first deploy creates, in your account:

- a D1 database `courier-crow` and an R2 bucket `courier-crow`, which hold all mail;
- a queue `courier-crow`, and an event subscription per domain that reports bounces and spam complaints to it;
- a Cloudflare Access application on `app.hostname`, with a policy that allows exactly your people and a service token the CLI uses to reach the app;
- a Worker `courier-crow` on `app.hostname` that serves the web app and its API and receives mail. Every 5 minutes it sends the series steps that are due. Once a day, at 03:00 UTC, it deletes uploads that no draft used for 24 hours and the stored content of app mail and of ended series enrolments after 30 days, removes what unsaved series enrolments and unsaved messages left behind, deletes delivery problems that belong to no message, finishes enrolments with no step left, and finishes the save of any message that stopped halfway (more than an hour ago), so its conversation, its counts and its contact are right. Each job does a bounded amount per day;
- for each domain: Email Routing with its MX and SPF records, a catch-all rule that sends all mail to the Worker, and the sending setup with its DKIM records;
- your domains, mailboxes and people in the app.

How long it takes:

- A new hostname can take a few minutes before it answers. If deploy says the app is not answering yet, wait and run deploy again.
- Sending can take 5 to 15 minutes after it is set up, while DNS changes spread. Deploy says so when it sets it up.

Warnings do not stop the deploy:

- `Sending is not set up for acme.dev yet. Receiving works. ...` Cloudflare did not accept the sending setup through the API. Open the link in the message, finish the step in the dashboard, and run deploy again.
- `The queue for delivery problems could not be created. ...` and other messages about delivery problems. Mail works, but bounces do not show. Do what the message says and run deploy again.
- `Could not end <email>'s open sessions ...` A person you removed lost access to mail at once, but stays signed in until their session ends.

Courier Crow needs the Workers Paid plan (see [What you need](../README.md#what-you-need)); it is not a warning to live with. On another plan, deploy says `Sending mail needs the Workers Paid plan ($5 a month). ...` when it sets up sending. Upgrade the account and run deploy again: until then mail is received, but sending, the daily clean-up and messages with many attachments fail.

## The .courier-crow folder

Deploy writes `.courier-crow/credentials.json` next to `mail.config.ts`. It holds the Access service token that lets the CLI talk to the app. Deploy adds `.courier-crow/` to the `.gitignore` in that folder. Never commit it: anyone with the token can change who has access. If it is lost, the next deploy creates a new token.

In a folder without `.courier-crow/`, for example a fresh clone of your config repository, `plan` cannot read the running app. It shows everything as new, as for a first deploy: the App section and every domain, mailbox and person. `deploy` then says `Created new deploy credentials because .courier-crow/credentials.json was missing.`, deploys the app again, plans again with the app's real state, and shows that plan and asks again before it changes mail, people or apps.

`.courier-crow/build/wrangler.json` is the Worker config deploy fills in; it is written again on every deploy.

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
