# Changelog

The packages `couriercrow`, `@couriercrow/client` and `@couriercrow/core` share one version. `bun run version:set <version>` sets it in all three; add a section here for every version.

## 0.1.0 (not published yet)

The first version for other developers.

- The product is called Courier Crow. The packages are `couriercrow` (the `crow` command, the built app and `defineMail`), `@couriercrow/client` (for apps that send) and `@couriercrow/core`.
- Shared mailboxes on your own domains, read and answered in the web app, set up from `mail.config.ts` with `crow plan` and `crow deploy`.
- Transactional mail from your apps through `@couriercrow/client`, with a log per app.
- Series of timed mails through Resend, with unsubscribe.
- Snippets and a contact list for mail you write by hand.
