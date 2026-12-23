# Changelog

The packages `couriercrow`, `@couriercrow/client` and `@couriercrow/core` share one version. Release Please sets it in all three and writes the section for each version here.

## [0.3.0](https://github.com/Artmann/courier-crow/compare/v0.2.0...v0.3.0) (2026-12-23)


### Features

* **web:** show details beside a conversation and line centred mail up ([580fc35](https://github.com/Artmann/courier-crow/commit/580fc356240aa2f31c26933747a61392bc7f30b0))
* **web:** show mail at its full size, with its images, along one left edge ([49d54ec](https://github.com/Artmann/courier-crow/commit/49d54ec35eb56fbba49adead6cf77b2fedc2f13b))

## [0.2.0](https://github.com/Artmann/courier-crow/compare/v0.1.1...v0.2.0) (2026-12-23)


### Features

* **api:** list the threads of every mailbox a person has ([71930d5](https://github.com/Artmann/courier-crow/commit/71930d5d238d412cf86e7759ce88532a4e79acea))
* **web:** show every mailbox in one sidebar on TanStack DB ([0842cf4](https://github.com/Artmann/courier-crow/commit/0842cf4617dc62e76f9ab09d86af68c5dc33c2a1))


### Bug Fixes

* **cli:** ask for the permissions Cloudflare has now and turn on Email Routing with Zone Settings ([c676baa](https://github.com/Artmann/courier-crow/commit/c676baaeccc1201bfd6df39404b58a1c58c791af))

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
