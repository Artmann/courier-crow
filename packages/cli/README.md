# couriercrow

The command line of Courier Crow: a self-hosted shared inbox for your side projects, defined in TypeScript and running in your own Cloudflare account. It holds the built app, deploys it to your account, and re-exports `defineMail` for your `mail.config.ts`.

It needs [Bun](https://bun.sh) 1.4.0 or later.

```bash
mkdir my-mail && cd my-mail
bunx couriercrow init   # writes package.json, mail.config.ts, .gitignore and .env.example
bun install
bun run doctor          # checks the token, its permissions, the plan, Zero Trust and your domains
bun run plan            # shows what deploy would change
bun run deploy
```

The package installs two names for the same command, `crow` and `couriercrow`. Type `bunx couriercrow <command>` or use the package scripts: in a folder where Courier Crow is not installed, `bunx crow` would download and run an unrelated npm package named `crow`.

Commands: `init`, `doctor`, `plan`, `deploy`, `purge`, `rotate-app-secret`, `set-secret` and `credentials show`. `bunx couriercrow` with no command lists them.

Everything else, from the Cloudflare account and the API token to sending from your apps, is in the README of the repository: https://github.com/Artmann/mailbox-next. The repository is private for now, so reading it needs access to it.
