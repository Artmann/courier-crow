# Contributing

This page is for working on Courier Crow itself. To run it for your own domains, follow the [README](README.md).

## Get started

You need [Bun](https://bun.sh) 1.4.0 or later.

```bash
git clone https://github.com/Artmann/courier-crow
cd courier-crow
bun install
```

### Run it locally

You need no Cloudflare account. In two terminals, from the repository root:

```bash
bun run --cwd apps/api demo   # the API with made-up mail, on localhost:8787
bun run --cwd apps/web dev    # the web app, on http://localhost:5173
```

You are signed in as Chris. The mail goes through the real receiving and sending code, but it lives in memory and nothing is sent. Restart the demo to start over. The mail is in `apps/api/scripts/demo.ts`.

The deployed API refuses every request that does not come through Cloudflare Access. The demo replaces that check, so it is for your own machine only.

### Screenshots

The screenshots in `docs/screenshots` show the demo, at 1440 by 900 and 390 by 844 pixels and twice the pixel density. Take them again when the web app changes how it looks.

## The repository

It is a Bun workspace:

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

## Checks

From the repository root:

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

The code style is in [AGENTS.md](AGENTS.md).

## Try your checkout on a real account

This builds the app from this repository and links the `crow` command into your config folder:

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
- Then go on with [Create an API token](README.md#3-create-an-api-token). For an app that sends, link the client the same way: `bun run build` and `bun link` in `packages/client`, then `bun link --save @couriercrow/client` in the app.

## Releasing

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
