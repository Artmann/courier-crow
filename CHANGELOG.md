# Changelog

The packages `couriercrow`, `@couriercrow/client` and `@couriercrow/core` share one version. Release Please sets it in all three and writes the section for each version here.

## [0.5.0](https://github.com/Artmann/courier-crow/compare/v0.4.0...v0.5.0) (2026-12-26)


### Features

* **api:** read bounces and complaints from Cloudflare's delivery events ([d2f05c3](https://github.com/Artmann/courier-crow/commit/d2f05c32ece264cfb1fffcff8edaf0a0e348cbb7))
* **api:** return delivery problems with sent mail ([e2bef83](https://github.com/Artmann/courier-crow/commit/e2bef830d84f01cec2b3f7e945604bda59553056))
* **api:** store the delivery problems of sent mail ([a029c0d](https://github.com/Artmann/courier-crow/commit/a029c0dee5170166dafd2318f751422e077c7f13))
* **cli:** manage the queue for delivery problems ([cefe774](https://github.com/Artmann/courier-crow/commit/cefe77453ca83d83e6ae2415dcad69e0093211af))
* **cli:** set up delivery problems on deploy ([8bb5c0a](https://github.com/Artmann/courier-crow/commit/8bb5c0aa3aab787b790e69c493f2206b5d795cb6))
* **web:** show when sent mail was not delivered ([2ab5319](https://github.com/Artmann/courier-crow/commit/2ab531955c8600a8326152fd32f2a9c1971eeedb))
* **web:** warn when a message fails the sender checks ([8b44396](https://github.com/Artmann/courier-crow/commit/8b4439647400701d53031698a80a7420d4a6ea53))


### Bug Fixes

* **api:** explain a send refused because the address is blocked ([2ce5168](https://github.com/Artmann/courier-crow/commit/2ce5168d3463c074f13546760e7a2c1658847a0a))
* **api:** refuse changes requested from other subdomains ([b994165](https://github.com/Artmann/courier-crow/commit/b9941650849afae0bbddff46014847a76a004301))
* **web:** show a bounce in the conversation that is open ([209f139](https://github.com/Artmann/courier-crow/commit/209f13960962f0ec65dfa8bfc23e540c4495084e))

## [0.4.0](https://github.com/Artmann/courier-crow/compare/v0.3.0...v0.4.0) (2026-12-26)


### Features

* **web:** give the details panel more room and leave out the sender checks ([e108371](https://github.com/Artmann/courier-crow/commit/e108371f9bb3941a325823d815860c54fdb86e78))
* **web:** open conversations at the newest message, with Reply always in reach ([e185dc7](https://github.com/Artmann/courier-crow/commit/e185dc714cd5fb0b588bf3308eae2ef3ae80558f))
* **web:** show the logo of the domain in the mail list, and choose only one mailbox ([b0b5354](https://github.com/Artmann/courier-crow/commit/b0b5354e6137a52e0e920eaacc9172acd97d66d5))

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
