# Slice 5: ready for other developers (Courier Crow)

## Context

Until now the project was built for its owner. A stranger who wants it on their own Cloudflare account has to clone the repository, build it, link two packages by hand, create an API token with ten permissions, and set up Zero Trust, before seeing a single screen. This slice makes it something a TypeScript developer installs from npm and sets up with a few commands. It also gives the product its name: **Courier Crow**.

The target user is a developer who is comfortable with a terminal and a config file in a repository. There is no click-to-deploy flow and no setup wizard in the browser.

Nothing in this slice publishes to npm or renames the GitHub repository. Those are the owner's to trigger.

## Decisions

| Topic | Decision | Why |
|---|---|---|
| Name | Courier Crow. "mailbox" stays the word for an address people read mail in | The owner chose it. A mailbox is still a mailbox. |
| Packages | `couriercrow` (the CLI, with the built app inside, and `defineMail` re-exported), `@couriercrow/client` (for apps that send), `@couriercrow/core` (internal, published because the other two depend on it) | One install for the config repo, one for an app. The bare name `crow` is taken on npm. |
| Command | `crow`, with `couriercrow` as a second name for the same binary | Short to type. The long name avoids a clash if another `crow` is installed. |
| Runtime | Bun is required for the CLI in this release. The client library runs anywhere `fetch` does | The CLI uses Bun's file, process and TypeScript loading. Supporting Node is a later slice. |
| Names in Cloudflare | Worker, database and bucket are named `courier-crow`; the Access application `Courier Crow`; tokens `courier-crow deploy <hostname>` and `courier-crow app <name> <hostname>` | Nothing is deployed, so renaming is free now and never again. |
| Local folder and variables | `.courier-crow/` next to the config; `COURIER_CROW_URL`, `COURIER_CROW_CLIENT_ID`, `COURIER_CROW_CLIENT_SECRET` for apps | Consistent with the name. |
| Config file | Still `mail.config.ts` with `defineMail` | It describes mail, and the name reads well. |
| Migrations | `0001_initial.sql` is frozen from this slice. Every later schema change is a new numbered file | Editing one file in place cannot work once anyone has deployed. |
| Deploy from CI | The deploy credentials can come from two environment variables instead of the local file | A workflow or a second machine has no `.courier-crow/credentials.json`. |
| Branding | `app.branding: { name?, accentColor? }` in the config | The web app is prebuilt, so this is the only way to make it yours without forking. |
| Local preview | Not in this slice | Useful, but separable. Listed under later work. |

## Goals, non-goals, anti-goals

**Goals**
- From nothing to a first plan in four commands, with clear guidance at each prerequisite the tool cannot do itself.
- A person can tell what is missing before deploy changes anything.
- Upgrading is `bun update` and `crow deploy`, and never loses data.
- The same config can be deployed from a laptop and from CI.

**Non-goals**
- Publishing, a website, a docs site, a logo.
- Node support for the CLI.
- A local preview command.
- More than one deployment per Cloudflare account.

**Anti-goals**
- A migration that is edited after release.
- A package that ships secrets, source maps or test files.
- A setup command that changes Cloudflare without showing a plan first.

## What the user does

```sh
mkdir my-mail && cd my-mail
bunx couriercrow init          # writes package.json, mail.config.ts, .gitignore, .env.example
bun install
bun run doctor                 # checks token, permissions, domain, plan, Zero Trust
bun run plan
bun run deploy
```

## Design

### Rename
Product name, package names, binary names, Cloudflare resource names, Access and token names, the local folder, environment variables, the web app's title, the README and designs. The domain word "mailbox" (a mailbox, `mailboxes`, `mailbox_access`, `MailboxAccess`, routes under `/api/mailboxes`) does not change. The recognition rules that find "our" resources in a Cloudflare account use the new names only; nothing was ever deployed under the old ones.

### Packages
- `packages/cli` becomes the package `couriercrow`: `bin` entries `crow` and `couriercrow`; `files` lists exactly what ships (the CLI source or its build, and `bundle/` without `worker.js.map`); it re-exports `defineMail` and the config types so `mail.config.ts` imports from `couriercrow`.
- `packages/client` becomes `@couriercrow/client`; `packages/core` becomes `@couriercrow/core`.
- Versions start at `0.1.0`, kept equal across the three by one script. `CHANGELOG.md` at the root.
- `bun run pack:check` packs each package into a temporary directory and fails if the tarball contains a source map, a test file, a `.env`, anything under `.courier-crow/`, or is larger than 5 MB; it also installs the three tarballs into a temporary project and runs `crow --version` and a type-check of a sample `mail.config.ts` and a sample client call. CI runs it.
- The CLI finds its bundle relative to its own installed location, and `checkBundle`'s "reinstall" message names the package.

### `crow init`
Creates, in the current directory and never overwriting an existing file: `package.json` (private, with `couriercrow` as a dependency and scripts `plan` and `deploy`), `mail.config.ts` (a commented example; asks for the hostname, one domain, one mailbox name and the person's name and email when run in a terminal, or takes `--hostname`, `--domain`, `--mailbox`, `--name`, `--email`), `.gitignore` (`node_modules`, `.courier-crow`, `.env`), `.env.example` (the two Cloudflare variables). Ends by printing the next steps, including the token link.

### API token link
`crow init` and `crow doctor` print a link that opens Cloudflare's "create token" page with the needed permissions preselected, if Cloudflare supports such a link today (check the current docs). If it does not, they print the permission list as now. The list keeps its single source in the CLI.

### `crow doctor`
Read-only. Checks, in order, and prints one line per check with a mark, what was found, and what to do when it fails: Bun version; the two Cloudflare environment variables; the token is valid; each permission the token needs (by calling one harmless read per area and telling "forbidden" from other errors); the account is on Workers Paid; Zero Trust is set up (the Access organization can be read) and a sign-in method exists; for each domain in the config: it is a zone in this account, whether it already has mail set up elsewhere; the app hostname is under a zone in this account; the deployed app's version against the CLI's; `RESEND_API_KEY` presence when the config has series. Exit code 0 when everything needed for `deploy` passes, 1 otherwise. `crow deploy` runs the same checks first and stops with the same lines when one fails.

### Migrations
- `apps/api/migrations/0001_initial.sql` is frozen. A test stores its SHA-256 and fails with `0001_initial.sql is released and must not change. Add a new migration file.` when it differs.
- New files are `000N_<what>.sql`. A test applies them in order to an empty database and compares the resulting schema with a committed snapshot, so a forgotten migration fails the build.
- `deploy` already applies migrations through Wrangler before deploying the Worker. The build id already covers the migrations. The README's upgrade section says so.
- The design states the compatibility rule: a migration must work with the previous Worker version still running (add columns and tables; never drop or rename in the same release that stops using them).

### Deploy credentials for CI
- `readCredentials` first looks at `COURIER_CROW_DEPLOY_CLIENT_ID` and `COURIER_CROW_DEPLOY_CLIENT_SECRET`; if both are set they win over the file.
- `crow credentials show` prints the two values from the local file, once, after a typed confirmation in a terminal (refuses when not a terminal), so they can be copied into a CI secret store.
- When deploy has to create new credentials in a non-interactive run it does not print the secret into the log: it fails with `Deploy credentials are missing or no longer valid. Run bunx couriercrow deploy once from a terminal, then copy the values with bunx couriercrow credentials show into your CI secrets.`
- New app credentials are never printed in a non-interactive run either; the same rule and a matching message apply (`App <name> needs credentials. Run bunx couriercrow deploy from a terminal to create and see them.`), and the rest of the deploy still completes.
- `examples/github-action/deploy.yml`: a workflow that runs `bun run plan` on pull requests and `bun run deploy --yes` on pushes to main, with the four secrets.

### Branding
`app.branding?: { accentColor?: string (a hex colour); name?: string (at most 40 characters) }`. Deploy passes it to the Worker as variables; `GET /api/me` returns it; the web app uses the name in the title, the header and the unread-count title, and the colour as its accent in light and dark themes. Defaults: `Courier Crow` and the current accent. A colour with too little contrast against the background in either theme is refused at validation with a message.

### Error messages

| Situation | Message |
|---|---|
| `init` in a folder that has a config | `mail.config.ts already exists here. Nothing was changed.` |
| `init` without a terminal and without flags | `Run bunx couriercrow init in a terminal, or pass --hostname, --domain, --mailbox, --name and --email.` |
| Bun too old | `Courier Crow needs Bun <version> or newer. You have <version>. Run bun upgrade.` |
| Run with Node | `Courier Crow's command line needs Bun. Install it from https://bun.sh, then run bunx couriercrow.` |
| Doctor: no Zero Trust | `Cloudflare Zero Trust is not set up for this account. Open <link>, choose a team name (the free plan is enough), then run bunx couriercrow doctor again.` |
| Doctor: sign-in methods without One-time PIN (`!`) | `Zero Trust has no One-time PIN. Only people its other sign-in methods know can sign in. For anyone else, add it under Zero Trust > Integrations > Identity providers > Add new > One-time PIN.` |
| Doctor: no sign-in method listed (`?`) | `Zero Trust lists no sign-in method. A new organization signs in members of your Cloudflare account through Cloudflare, which may not be listed. For anyone else, add One-time PIN under Zero Trust > Integrations > Identity providers > Add new > One-time PIN.` |
| Doctor: hostname not under a zone | `mail.acme.dev is not under a domain in this Cloudflare account. Add acme.dev to Cloudflare first, or change app.hostname.` |
| Migration file changed | `0001_initial.sql is released and must not change. Add a new migration file.` |
| CI without credentials | `Deploy credentials are missing or no longer valid. Run bunx couriercrow deploy once from a terminal, then copy the values with bunx couriercrow credentials show into your CI secrets.` |
| Bad accent colour | `app.branding.accentColor "#fff" is hard to read on a light background. Pick a darker colour.` (and the matching text for dark) |

## Later work, not in this slice
- `crow dev`: the app running locally with sample mail.
- Node support for the CLI.
- More than one deployment per account.
- A docs site.

## Verification
- `pack:check` in CI, as described.
- Tests for `init` (files written, nothing overwritten, flags and prompts), `doctor` (each check's pass and fail line with the stateful fakes), the migration freeze and snapshot tests, credentials from the environment, the non-interactive rules, branding validation and its use in the web app.
- A full-text check that the old product name no longer appears in user-facing strings, package names, resource names or docs, while the domain word "mailbox" is untouched.
- Not verified: anything against real Cloudflare or npm. The token-template link and the Zero Trust sign-in-method read go on the spike list.

## Changes made while building

- The token link carries only the seven permissions whose keys Cloudflare documents, and the list is printed with it: a user-token link drops unknown keys without a word (spike question 31).
- Doctor reads the plan through the account's subscriptions, which needs Billing Read; without it the plan line is a warning, not a failure (spike question 34).
- Every check has three results: pass, fail (positively known to be wrong) and unknown (`?`: an HTTP or decode problem, or an answer it does not recognise). Unknown says what could not be checked and why, and never blocks doctor or deploy. The plan check passes on Workers Paid and is otherwise unknown (`Could not tell whether this account is on Workers Paid. Courier Crow needs it. Check under Workers & Pages > Plans.`): Cloudflare documents no marker of Workers Free. `crow deploy --skip-checks` skips the checks and prints `Skipped the checks. Run bunx couriercrow doctor to see them.`
- Core and the client ship built JavaScript and declarations; in the repository every tool reads the sources through the `@couriercrow/source` export condition, because `bun pm pack` ignores `publishConfig`. It was `source` at first; renamed so no outside tool that knows a `source` condition reads the TypeScript of an installed package. `pack:check` fails on a bare `source` condition in a packed manifest and checks that esbuild with its default conditions reads `dist/`. `bun run version:set` also updates `bun.lock`, because `bun pm pack` takes the version of a workspace dependency from there.
- `deploy` decides whether the deploy credentials can be reused before it creates anything, so a run without a terminal changes nothing when it must stop.
- The branding is part of the app version deploy compares, so a change to it alone deploys the Worker again.
- `@couriercrow/client` has two entries. The base one takes `html` and `text` and has no reference to React Email, so esbuild, `bun build`, Vite, webpack and Wrangler bundle it without the optional peer. `@couriercrow/client/react` has the same `createMailClient` with `template` support and imports `@react-email/render` statically. `pack:check` bundles the base entry in a project that has only the client installed.
- The client's build inlines core's dependency-free `mail-rules` into its `dist`, so the published client depends on nothing: not on `@couriercrow/core`, and so not on Effect. Core is published for the CLI. `pack:check` installs the client alone and fails if `@couriercrow/core`, `effect` or React come with it.
- Doctor's permission lines say `The token can reach <area> (doctor cannot tell Read from Edit; deploy needs Edit)`. Next to the token link, `init`, `doctor` and the README say which permissions the link preselects and which to add by hand, worded from the permission list (`The link preselects seven permissions. Add these three by hand before creating the token: …`). The link keeps `accountId=*`: Cloudflare's page documents only `*`, not a single account id.
- Sign-in methods: Cloudflare's docs say a new Zero Trust organization gets the Cloudflare identity provider, limited to members of the account, and that One-time PIN is no longer added on its own. They do not say whether the identity providers list shows the Cloudflare one. So doctor passes with One-time PIN, warns (`!`) when other methods are listed but not One-time PIN, and is unknown (`?`) when none is listed; none of these block deploy. The README's prerequisite and troubleshooting row say the same.
- The CLI package ships a short README that links to the repository. The test doubles (`cloudflare-client.fake.ts`, `mailbox-api.fake.ts`, `terminal.fake.ts`, `wrangler.fake.ts`) are files of their own that `files` leaves out. `couriercrow` has its own small bin file, so the tarball lists every file once; `pack:check` fails on a duplicate entry, a `*.fake.ts` file or a CLI without a README.
- `app.authenticationHost?: string` (a host name, validated as one) replaces editing `wrangler.jsonc` and rebuilding, which a person who installed the package cannot do. Deploy passes it as `AUTHENTICATION_HOST`. It is a part of its own in the app version (`+auth-<hash>`), so a change to it alone deploys the Worker again and the plan shows a line for it.
- Accent-coloured text has its own colour per theme (`--accent-text`). For a custom accent, `accentPalette` in core works out the soft tint (18% of the accent in the background, in oklch, in the accent's hue) and moves the accent's lightness until the text reads at 4.5:1 on the tint and on both backgrounds of the theme; the web app sets those as `--accent-soft-light|dark` and `--accent-text-light|dark` and `styles.css` picks the theme's. The default accent reads at 4.69:1 (light) and 5.46:1 (dark) on its tint. Tests compute the ratios from `styles.css` and from the values the app sets.
- What a person is told to type is `bunx couriercrow <command>` or a package script (`bun run doctor`, `bun run plan`, `bun run deploy`; `init` writes all three). `bunx crow` with a space after it appears nowhere: where Courier Crow is not installed, bunx would download and run an unrelated npm package named `crow`. A test in `scripts/` fails on it. The `crow` binary stays as a convenience.
