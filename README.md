# Courier Crow

A shared inbox for your side projects, running in your own Cloudflare account.

List your domains, mailboxes and people in one TypeScript file and run one command. You get `hello@` for every project, in one web app, with no price per mailbox or per person.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/conversation-dark.png">
  <img src="docs/screenshots/conversation.png" alt="The inbox: conversations of two domains on the left, an open conversation in the middle, and earlier mail with the same person on the right.">
</picture>

- **All your domains in one inbox.** Read, search, reply and archive, with keyboard shortcuts and a dark theme.
- **Shared with the people you choose.** Everyone in a mailbox sees the same mail and the same drafts.
- **Mail from your apps too.** Send password resets, receipts and timed series, and see what was sent.
- **Your data stays with you.** Mail is stored in your own Cloudflare database and bucket.

It is a web app, not a mail server: there is no IMAP, POP or SMTP, so it does not work with Apple Mail or Outlook.

[Get started](#get-started) · [Screenshots](#screenshots) · [Change your setup](#change-your-setup) · [Guides](#guides)

## What you need

- A [Cloudflare](https://dash.cloudflare.com) account on the **Workers Paid plan** ($5 a month).
- Your domain added to that account, using Cloudflare's nameservers.
- [Bun](https://bun.sh) 1.4.0 or later on your computer.

The plan includes 3,000 sent messages a month at the time of writing; Cloudflare bills what goes over that. Receiving mail costs nothing extra, sign-in is free for up to 50 people, and storage for a few mailboxes fits in what the plan includes.

> [!IMPORTANT]
> Courier Crow takes over **all** incoming mail for the domains you list. If a domain already receives mail somewhere else, start with another one. Deploy stops when it finds an existing mail setup, and replaces it only when you say so.

## Get started

### 1. Prepare your Cloudflare account

In the [Cloudflare dashboard](https://dash.cloudflare.com), add your domain and switch the account to the Workers Paid plan, if you have not already.

### 2. Set up Zero Trust

Cloudflare Zero Trust handles sign-in to your inbox. You set it up once:

1. Open **Zero Trust** in the dashboard. Choose any team name, and the Free plan.
2. To let in people who are not members of your Cloudflare account, go to **Integrations > Identity providers > Add new** and add **One-time PIN**. They then sign in with a code sent to their email.

### 3. Create an API token

The token lets the command line set things up in your account. [Open the token form with most permissions filled in](https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=%5B%7B%22key%22%3A%22d1%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22workers_r2%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22workers_scripts%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22teams%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22workers_routes%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22dns%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22zone_settings%22%2C%22type%22%3A%22edit%22%7D%5D&accountId=%2A&zoneId=all&name=courier-crow).

The link preselects seven permissions. Add these three by hand before creating the token: Email Routing Rules (Edit), Email Sending (Edit), Queues (Edit).

Under **Account Resources**, include your account. Under **Zone Resources**, include your domains. Then create the token and copy it: Cloudflare shows it only once. Copy your account id too, from the overview page of your domain, under API.

<details>
<summary>All ten permissions, to check the form against</summary>

Each one must be Edit, not Read.

- `Account > D1 > Edit`
- `Account > Workers R2 Storage > Edit`
- `Account > Workers Scripts > Edit`
- `Account > Zero Trust > Edit`
- `Account > Email Sending > Edit`
- `Account > Queues > Edit`
- `Zone > Workers Routes > Edit`
- `Zone > DNS > Edit`
- `Zone > Email Routing Rules > Edit`
- `Zone > Zone Settings > Edit`

</details>

### 4. Create your config

```bash
mkdir my-mail && cd my-mail
bunx couriercrow init
bun install
cp .env.example .env
```

`init` asks for your domain, a first mailbox, the address of the web app (such as `mail.acme.dev`), your name and your email. Then open `.env` and fill in the account id and the token from step 3:

```bash
CLOUDFLARE_ACCOUNT_ID=...
CLOUDFLARE_API_TOKEN=...
```

### 5. Check and deploy

```bash
bun run doctor   # checks your account and token, and says how to fix what is missing
bun run plan     # shows what deploy would change
bun run deploy   # shows the plan again, asks, and sets everything up
```

A new address can take a few minutes to answer, and sending can take 5 to 15 minutes to start working. If deploy says something is not ready yet, wait and run it again: it skips what is done.

### 6. Open your inbox

Go to the address you chose, for example `https://mail.acme.dev`, and sign in with the email from your config. Send a mail to your new mailbox from another account. It shows up within a minute.

Something wrong? See [Troubleshooting](docs/troubleshooting.md).

## Screenshots

These show made-up mail.

| Reply | HTML mail |
|---|---|
| ![Writing a reply under a conversation. The draft is saved.](docs/screenshots/reply.png) | ![An invoice with its design and its attachment.](docs/screenshots/html-mail.png) |

**What your apps sent**

![A list of the mail an app sent, with recipient, subject, template and state. One message failed.](docs/screenshots/app-log.png)

**On your phone**

<p>
  <img src="docs/screenshots/phone-inbox.png" width="280" alt="The list of conversations on a phone.">
  <img src="docs/screenshots/phone-conversation.png" width="280" alt="An open conversation on a phone.">
</p>

## Change your setup

Everything is in `mail.config.ts`:

```ts
import { defineMail } from 'couriercrow'

export default defineMail({
  // The address of the web app.
  app: { hostname: 'mail.acme.dev' },

  // Each mailbox lists the people who can read it and send from it.
  domains: {
    'acme.dev': {
      mailboxes: {
        billing: { people: ['chris'] },
        hello: { people: ['chris', 'sam'] }
      }
    }
  },

  // Everyone who can sign in, with this email. The name is on the mail they send.
  people: {
    chris: { email: 'chris@example.com', name: 'Chris' },
    sam: { email: 'sam@example.com', name: 'Sam' }
  }
})
```

Edit it, then run `bun run plan` and `bun run deploy`. Deploy never deletes mail: a mailbox you remove is archived, and its people can still read it.

Keep the folder in a private git repository. `init` wrote a `.gitignore` that leaves out your token and the deploy credentials.

To upgrade to a new version:

```bash
bun update couriercrow
bun run deploy
```

## Sending mail from your app

Your apps can send mail such as password resets and receipts through the same deployment, with plain HTML or React Email templates:

```ts
import { createMailClient } from '@couriercrow/client'

const mail = createMailClient({
  clientId: process.env.COURIER_CROW_CLIENT_ID,
  clientSecret: process.env.COURIER_CROW_CLIENT_SECRET,
  url: process.env.COURIER_CROW_URL
})

await mail.send({
  from: 'no-reply@acme.dev',
  html: '<p>Thanks for your order.</p>',
  idempotencyKey: `order-${order.id}`,
  subject: 'Your order',
  templateName: 'order-confirmation',
  text: 'Thanks for your order.',
  to: customer.email
})
```

[Sending mail from your app](docs/sending-from-apps.md) shows how to add an app to the config, and how to send a timed series such as onboarding mail.

## Guides

- [Using the web app](docs/using-the-app.md): reading, replying, drafts and keyboard shortcuts.
- [Deploying and changing things](docs/deploying.md): domains, people, your own name and colour, upgrades, CI and deleting mail.
- [Sending mail from your app](docs/sending-from-apps.md): the client library, the log and series.
- [Troubleshooting](docs/troubleshooting.md): what each message means, and known gaps.

## Good to know

Courier Crow is young. There is no spam filter, there are no notifications for new mail, and bounces are not shown. Series and parts of sending from apps have not been checked against the real services yet. The full list is under [Known gaps](docs/troubleshooting.md#known-gaps).

Type `bunx couriercrow`, not `bunx crow`: outside your config folder, `bunx crow` runs an unrelated package.

## Contributing

To work on Courier Crow itself, see [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT. See [LICENSE](LICENSE).
