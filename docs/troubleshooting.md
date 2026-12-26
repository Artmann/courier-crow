# Troubleshooting

| Message | What to do |
|---|---|
| `Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID before running crow. ...` | Set both, in the shell or in `.env` in the folder you run the command from. |
| `Cloudflare rejected the API token. ...` | The token is wrong or was deleted. Create a new one: [Create an API token](../README.md#3-create-an-api-token). |
| `Cloudflare could not find the account (HTTP 404). Check CLOUDFLARE_ACCOUNT_ID.` | Copy the account id again from the dashboard. |
| `The Cloudflare API token is missing a permission for acme.dev. ...` | Add the zone permissions to the token, and make sure its Zone Resources include that domain. |
| `The Cloudflare API token cannot manage <what> in this account. Add the permission <permission> ...` | Edit the token and add the permission named in the message. |
| `The Cloudflare API token cannot read the Access organization. ...` | Add the Zero Trust permission. If it is there, set up Zero Trust once in the dashboard. |
| `acme.dev is not a zone in this Cloudflare account. ...` | Add the domain to Cloudflare and switch its nameservers to Cloudflare, or fix the name in the config. |
| `acme.dev already has MX records pointing to ... Run deploy with --take-over to continue.` | Mail for the domain goes somewhere else today. Run deploy with `--take-over` if Courier Crow should take it over. |
| `The Courier Crow app was deployed but is not answering at mail.acme.dev yet. ...` | DNS for a new hostname can take a few minutes. Wait and run deploy again. |
| `The Courier Crow app at mail.acme.dev rejected the deploy credentials. ...` | Delete `.courier-crow/credentials.json` and run deploy again; it creates new ones. |
| `No Access service token found in .courier-crow/credentials.json. Run deploy to create one.` | Purge or rotate-app-secret ran before the first deploy, or from a folder without `.courier-crow/`. Run it from the folder of your config, or run deploy first. |
| `Sending is not set up for acme.dev yet. Receiving works. ...` | Finish the sending step at the link in the message, then run deploy again. |
| Bounces are not shown, or `Delivery problems will not be shown: ...` | Run `bunx couriercrow doctor`. When it says `Account > Queues > Edit is missing`, add that permission to the token and run deploy again. It must be Edit: with Read, every plan shows the queue as a change that deploy cannot make. When another program reads the queue `courier-crow`, remove its consumer in the Cloudflare dashboard and run deploy again. A new domain takes about 10 minutes, and mail sent before that shows nothing. |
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

- There is no spam filter.
- There are no notifications for new mail. The browser tab shows the unread count.
- "Sent" means Cloudflare accepted the message for delivery. Bounces and spam complaints show when Cloudflare reports them; many mail services do not report complaints.
- Two parts of sending from apps are not checked against Cloudflare yet: that a service token in a second non-identity policy (`Courier Crow apps`) is let through, and how large an HTML body `send_email` takes. Both are listed as open questions in the [design](superpowers/specs/2026-11-23-mailbox-design.md).
- The log of a removed app cannot be read until the app is added back under the same name.
- Series: there is no bounce or complaint handling from Resend yet. A bounced address keeps getting the next steps, and a spam complaint does not unsubscribe.
- Series: a step's content is fixed at enrolment. Cancel and enrol again with a new key to change it.
- Unsubscribe links appear in your Cloudflare Workers logs. A link can only unsubscribe its own address.
- Series: after you change `app.hostname`, the unsubscribe links in mail already sent point to the old hostname and stop working. Unsubscribing by mail (the `unsubscribe+…` address in the `List-Unsubscribe` header) still works.
- Series: Resend's answers, an Access bypass application on a path, and `wrangler secret put` against the deployed Worker are not checked against the real services yet.
- SPF, DKIM and DMARC show "Not checked" until `app.authenticationHost` is set in `mail.config.ts`: the host name Cloudflare's receiving servers write into the `Authentication-Results` header of received mail. Set it, for example `app: { authenticationHost: 'mx.example.net', hostname: 'mail.acme.dev' }` with the real name, and run `bun run deploy`. The plan shows the change, and deploy passes it to the Worker as `AUTHENTICATION_HOST`.
- One Courier Crow app per Cloudflare account, deployed by one person at a time.
- The token link preselects seven of the ten permissions: Cloudflare documents no link key for Email Routing Rules, Email Sending and Queues. Add those by hand. The link also cannot preset your one account: Cloudflare documents only "all accounts" for it.
- A project on `moduleResolution: node` (TypeScript 5 and older) finds `couriercrow`, `@couriercrow/core` and `@couriercrow/client`, but not `@couriercrow/client/react`, and the config types there are `any`: Effect, which they are built from, publishes its types only through `exports`. Use `bundler`, `node16` or `nodenext`.
- Doctor cannot tell a permission at Read from one at Edit. Deploy needs Edit and fails later on a Read permission.
- Doctor reads the Workers plan only when the token has `Account > Billing > Read`, and it can only confirm Workers Paid: any other answer is a `?` line.
