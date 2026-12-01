# Changelog

The packages `couriercrow`, `@couriercrow/client` and `@couriercrow/core` share one version. Release Please sets it in all three and writes the section for each version here.

## [0.1.1](https://github.com/Artmann/courier-crow/compare/v0.1.0...v0.1.1) (2026-12-01)


### Miscellaneous Chores

* **release:** publish 0.1.1 to test the release workflow ([eddca38](https://github.com/Artmann/courier-crow/commit/eddca384363c2e10944f3ef4dade621d265d320c))

## 0.1.0 (2026-11-30)

The first version for other developers.

- The product is called Courier Crow. The packages are `couriercrow` (the `crow` command, the built app and `defineMail`), `@couriercrow/client` (for apps that send) and `@couriercrow/core`.
- Shared mailboxes on your own domains, read and answered in the web app, set up from `mail.config.ts` with `crow plan` and `crow deploy`.
- Transactional mail from your apps through `@couriercrow/client`, with a log per app.
- Series of timed mails through Resend, with unsubscribe.
- Snippets and a contact list for mail you write by hand.
