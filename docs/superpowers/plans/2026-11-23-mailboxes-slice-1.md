# Mailboxes (Slice 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Declare mail domains, mailboxes and people in a TypeScript config, deploy them to one Cloudflare account, and read, reply and compose in our own web UI.

**Architecture:** One Cloudflare Worker (`apps/api`) receives mail through Email Routing, stores raw messages in R2 and rows in D1, serves a JSON API under `/api`, and serves the built web UI (`apps/web`) as static assets on the same hostname behind Cloudflare Access. A CLI (`packages/cli`) reads `mail.config.ts`, compares it with Cloudflare and the API, and applies the difference. Pure domain logic lives in `packages/core` and is shared by all three.

**Tech Stack:** Bun workspaces, Turborepo, TypeScript 7, oxlint, Effect (`effect`, `@effect/platform`, `@effect/sql`, `@effect/sql-d1`, `@effect/sql-sqlite-bun`), Cloudflare Workers, D1, R2, Email Routing, Email Service, Access, Wrangler, postal-mime, React, Vite, Tailwind 4, shadcn/ui, Lucide, React Router, TanStack Query, React Hook Form, tiny-invariant.

**Spec:** `docs/superpowers/specs/2026-11-23-mailbox-design.md`

## Global Constraints

- Follow `AGENTS.md`: single quotes, no semicolons, braces on every control statement, whole words for names, no CONSTANT_CASE, alphabetical ordering, no `any`, no non-null assertions, `??` over `||`, no floating promises.
- Tests sit next to the implementation (`thing.ts`, `thing.test.ts`), run with `bun test`, use `toEqual` and compare whole objects.
- Backend code is written with Effect. Validation uses Effect Schema, not Zod. Storage is D1 and R2, not MongoDB.
- Every external call (Cloudflare API, `send_email`, R2, D1) has a timeout. No module-level collections that grow per request.
- Lists returned by the API are paged, 50 items at most.
- Message size limit is 25 MiB. Sending limit is 50 recipients and 32 attachments per message.
- User-facing error messages are copied verbatim from the "Error messages" table in the spec.
- Mail must never be lost: a received message is stored in R2 before anything else, or it is rejected.
- `deploy` never deletes mail. Removal archives.
- Compose is plain text in this slice. Received HTML is displayed.
- Before using any Cloudflare, Effect or TypeScript 7 API, read the current docs. Do not rely on memory.
- Commit messages use Conventional Commits with a sub-system scope (`core`, `api`, `cli`, `web`, `repo`). No AI footer.

## Review Focus

1. The same inbound message delivered twice (the sending server retried): it is stored once per mailbox. Test in Task 6.
2. Inbound mail with no `Message-ID`, no subject, or a body that fails to parse: it is stored, gets its own thread, and shows as `(no subject)` or as unparsed with a raw download. Test in Task 6.
3. Send pressed twice on the same draft: the provider is called once and the second call returns the same message. Test in Task 8.
4. Received HTML containing scripts or remote images: no script runs and no remote image loads until the reader allows it. Test in Task 13.
5. A config that names the same personal email for two people, or a mailbox name with capitals, spaces or `+`: `validateMailConfig` fails with a message naming the entry. Test in Task 2.

## File Structure

```
apps/api/
  migrations/0001_initial.sql        D1 schema
  src/worker.ts                      Worker entry: fetch() and email()
  src/database/                      Sql layer, repositories per aggregate
  src/receiving/                     inbound handler, MIME parsing
  src/sending/                       MailSender service, send and retry
  src/reading/                       me, threads, thread, flags, search, attachments
  src/administration/                state, apply, purge
  src/identity/                      Access JWT check, Identity service
  src/storage/                       RawMailStore service (R2)
  wrangler.jsonc
apps/web/src/
  api/                               typed fetch client and query hooks
  mailboxes/                         switcher, thread list
  threads/                           thread view, HTML frame, compose
packages/core/src/
  addresses.ts  config.ts  desired-state.ts  messages.ts  threading.ts  changes.ts  errors.ts  index.ts
packages/cli/src/
  bin.ts  load-config.ts  cloudflare/  plan.ts  deploy.ts  purge.ts  render.ts
packages/ui/src/                     shadcn components shared by apps/web
```

---

### Task 0: Cloudflare spike (throwaway)

Needs from Chris: a spare domain on Cloudflare DNS, a Workers Paid account, and an API token. Nothing from the spike is kept except the findings file.

**Files:**
- Create: `docs/superpowers/specs/2026-11-23-cloudflare-spike-findings.md`
- Create (then delete): `spike/` with one Worker

- [ ] **Step 1:** Deploy one Worker with an `email()` handler and a `send_email` binding on the spare domain. Record whether one Worker can do both.
- [ ] **Step 2:** Make `email()` throw. Send mail from Gmail. Record what the sender sees and whether the sending server retries. Then try each documented way to signal a temporary failure and record which one causes a retry.
- [ ] **Step 3:** Onboard the sending domain using only the API (`POST /zones/{zone_id}/email/sending/subdomains` and related endpoints). Record the exact calls, or that a dashboard step is required and its URL.
- [ ] **Step 4:** Send to an address that does not exist. Record whether the bounce can be read through any API, binding, webhook or event.
- [ ] **Step 5:** Create an Access application, a policy with an email list, and a service token through the API. Record the calls and whether first-time Zero Trust setup needs the dashboard. Open the protected page on a phone and record the sign-in steps.
- [ ] **Step 6:** Write the findings file with one section per question, then update the spec where an answer changes it. Delete `spike/`.
- [ ] **Step 7:** Commit: `docs(repo): record Cloudflare spike findings`.

Tasks 6, 8, 9 and 11 read the findings file before starting.

---

### Task 1: Monorepo scaffold

**Files:**
- Delete: `index.ts`
- Modify: `package.json`, `tsconfig.json` (becomes `tsconfig.base.json`), `AGENTS.md`, `README.md`, `.gitignore`
- Create: `turbo.json`, `bunfig.toml`, `.oxlintrc.json`, `.github/workflows/ci.yml`
- Create: `package.json`, `tsconfig.json`, `src/index.ts` in each of `apps/api`, `apps/web`, `packages/core`, `packages/cli`, `packages/ui`

**Interfaces:**
- Produces: workspace packages `@mailbox/api`, `@mailbox/web`, `@mailbox/core`, `@mailbox/cli`, `@mailbox/ui`. Root scripts `check` (tsc), `lint` (oxlint), `test` (bun test), `build`, each run through Turbo.

- [ ] **Step 1:** Set root `package.json` to private with `workspaces: ['apps/*', 'packages/*']`, pin `typescript@^7`, `turbo`, `oxlint`, and add the four scripts in alphabetical order.
- [ ] **Step 2:** Move compiler options to `tsconfig.base.json` with `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`. Each package `tsconfig.json` extends it.
- [ ] **Step 3:** Create the five packages, each exporting one placeholder value from `src/index.ts`, with `packages/core` exporting through an explicit `exports` map.
- [ ] **Step 4:** Add `packages/core/src/index.test.ts` asserting the placeholder, so `bun test` has something to run.
- [ ] **Step 5:** Add CI running `check`, `lint`, `test` as three parallel jobs on Bun.
- [ ] **Step 6:** In `AGENTS.md`, replace "Mongo DB (with Esix)" and "Zod" under Prefered Tools with "Cloudflare D1 and R2", "Effect" and "Effect Schema", and replace the Esix sentence under Testing with: "API tests run the endpoint against an in-memory SQLite database and assert the stored rows."
- [ ] **Step 7:** Run `bun install && bun run check && bun run lint && bun run test`. Expected: all pass.
- [ ] **Step 8:** Commit: `chore(repo): scaffold monorepo`.

---

### Task 2: Addresses and config (`packages/core`)

**Files:**
- Create: `packages/core/src/addresses.ts`, `config.ts`, `desired-state.ts`, `errors.ts` and a `.test.ts` next to each of the first three
- Modify: `packages/core/src/index.ts`

**Interfaces:**
- Produces:

```ts
// addresses.ts
type DomainName = string & Brand<'DomainName'>
type EmailAddress = string & Brand<'EmailAddress'>
const DomainName: Schema<DomainName, string>
const EmailAddress: Schema<EmailAddress, string>   // lower-cased on decode
function mailboxAddress(localPart: string, domain: DomainName): EmailAddress
function normalizeRecipient(address: string): EmailAddress   // lower-case, drop '+tag'

// errors.ts
class ConfigError extends Schema.TaggedError<ConfigError>()('ConfigError', { message: Schema.String }) {}

// config.ts
interface MailConfig {
  app: { hostname: DomainName }
  domains: Record<string, { mailboxes: Record<string, { people: readonly string[] }> }>
  people: Record<string, { email: EmailAddress; name: string }>
}
function defineMail(config: MailConfigInput): MailConfigInput   // identity, for typing
function validateMailConfig(input: unknown): Effect<MailConfig, ConfigError>

// desired-state.ts
interface DesiredState {
  domains: readonly DomainName[]
  mailboxes: readonly { address: EmailAddress; domain: DomainName; people: readonly EmailAddress[] }[]
  people: readonly { email: EmailAddress; name: string }[]
}
function desiredState(config: MailConfig): DesiredState   // every list sorted
```

- [ ] **Step 1: Write failing tests**

```ts
test('normalizeRecipient lower-cases and drops the tag', () => {
  expect(normalizeRecipient('Hello+News@Acme.Dev')).toEqual('hello@acme.dev')
})

test('validateMailConfig rejects a mailbox that lists an unknown person', async () => {
  const result = await Effect.runPromise(Effect.flip(validateMailConfig(configWithUnknownSam)))
  expect(result.message).toEqual(
    'Mailbox hello@acme.dev lists "sam", but there is no person named "sam" under people. Add them or remove the name.'
  )
})

test('validateMailConfig rejects two people with the same email', ...)
// 'People "chris" and "christoffer" both use chris@example.com. Give each person their own email.'

test('validateMailConfig rejects an invalid mailbox name', ...)
// for 'Hello', 'he llo' and 'a+b':
// 'Mailbox name "Hello" on acme.dev is not valid. Use lower-case letters, digits, dots, dashes or underscores.'

test('desiredState flattens and sorts the example config', () => {
  expect(desiredState(exampleConfig)).toEqual({
    domains: ['acme.dev'],
    mailboxes: [
      { address: 'billing@acme.dev', domain: 'acme.dev', people: ['chris@example.com'] },
      { address: 'hello@acme.dev', domain: 'acme.dev', people: ['chris@example.com', 'sam@example.com'] }
    ],
    people: [
      { email: 'chris@example.com', name: 'Chris' },
      { email: 'sam@example.com', name: 'Sam' }
    ]
  })
})
```

`exampleConfig` is the config from the spec's "What the user writes".

- [ ] **Step 2:** Run `bun test packages/core`. Expected: FAIL, modules missing.
- [ ] **Step 3:** Implement the four modules. Shape errors come from Effect Schema; the three cross-reference rules above are checked after decoding.
- [ ] **Step 4:** Run `bun test packages/core`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(core): add mail config and addresses`.

---

### Task 3: Message states and threading (`packages/core`)

**Files:**
- Create: `packages/core/src/messages.ts`, `threading.ts`, with tests

**Interfaces:**
- Produces:

```ts
// messages.ts
type MessageId = string & Brand<'MessageId'>
type ThreadId = string & Brand<'ThreadId'>
interface MessageContent {
  cc: readonly EmailAddress[]
  from: { address: EmailAddress; name: string | null }
  id: MessageId
  mailbox: EmailAddress
  subject: string
  text: string
  threadId: ThreadId
  to: readonly EmailAddress[]
}
type Draft = MessageContent & { state: 'draft' }
type QueuedMessage = MessageContent & { state: 'queued' }
type SentMessage = MessageContent & { providerMessageId: string; sentAt: Date; state: 'sent' }
type FailedMessage = MessageContent & { reason: string; state: 'failed' }
type ReceivedMessage = MessageContent & { html: string | null; isParsed: boolean; receivedAt: Date; state: 'received' }
type Message = Draft | FailedMessage | QueuedMessage | ReceivedMessage | SentMessage

class SendRefused extends Schema.TaggedError<SendRefused>()('SendRefused', { message: Schema.String }) {}

function queueDraft(draft: Draft, limits: { attachmentCount: number; sizeInBytes: number }): Either<QueuedMessage, SendRefused>
function markSent(message: QueuedMessage, providerMessageId: string, sentAt: Date): SentMessage
function markFailed(message: QueuedMessage | SentMessage, reason: string): FailedMessage
function retryFailed(message: FailedMessage): QueuedMessage

// threading.ts
interface ThreadingHeaders { inReplyTo: string | null; messageId: string | null; references: readonly string[] }
function threadCandidates(headers: ThreadingHeaders): readonly string[]   // inReplyTo first, then references newest first, no duplicates
function displaySubject(subject: string | null): string                   // '(no subject)' when empty
```

- [ ] **Step 1: Write failing tests**

```ts
test('queueDraft refuses 62 recipients', () => {
  expect(queueDraft(draftWithRecipients(62), smallLimits)).toEqual(
    Either.left(new SendRefused({ message: 'This message has 62 recipients. The limit is 50. Remove some recipients or send it in two parts.' }))
  )
})

test('queueDraft refuses a 31 MiB message', ...)
// 'This message is 31 MiB. The limit is 25 MiB. Remove an attachment or share a link instead.'

test('queueDraft refuses 33 attachments', ...)
// 'This message has 33 attachments. The limit is 32. Remove some attachments or send it in two parts.'

test('queueDraft refuses a draft with no recipients', ...)
// 'Add at least one recipient before sending.'

test('a queued message becomes sent, a sent message can fail, a failed message can be retried', () => {
  // assert each whole resulting object
})

test('threadCandidates puts inReplyTo first, then references newest first', () => {
  expect(threadCandidates({ inReplyTo: '<c@x>', messageId: '<d@x>', references: ['<a@x>', '<b@x>', '<c@x>'] }))
    .toEqual(['<c@x>', '<b@x>', '<a@x>'])
})

test('threadCandidates is empty when there are no headers', ...)
test('displaySubject falls back to (no subject)', ...)
```

Recipient count is `to` plus `cc`.

- [ ] **Step 2:** Run `bun test packages/core`. Expected: FAIL.
- [ ] **Step 3:** Implement both modules as pure functions.
- [ ] **Step 4:** Run `bun test packages/core`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(core): add message states and threading`.

---

### Task 4: Planning changes (`packages/core`)

**Files:**
- Create: `packages/core/src/changes.ts`, `changes.test.ts`

**Interfaces:**
- Consumes: `DesiredState` from Task 2.
- Produces:

```ts
interface CurrentState {
  domains: readonly DomainName[]
  mailboxes: readonly { address: EmailAddress; domain: DomainName; people: readonly EmailAddress[]; state: 'active' | 'archived' }[]
  people: readonly { email: EmailAddress; name: string }[]
}
type Change =
  | { _tag: 'AddDomain'; domain: DomainName }
  | { _tag: 'AddMailbox'; address: EmailAddress; domain: DomainName }
  | { _tag: 'AddPerson'; email: EmailAddress; name: string }
  | { _tag: 'ArchiveMailbox'; address: EmailAddress }
  | { _tag: 'GrantAccess'; mailbox: EmailAddress; person: EmailAddress }
  | { _tag: 'RemoveDomain'; domain: DomainName }
  | { _tag: 'RemovePerson'; email: EmailAddress }
  | { _tag: 'RenamePerson'; email: EmailAddress; name: string }
  | { _tag: 'RestoreMailbox'; address: EmailAddress }
  | { _tag: 'RevokeAccess'; mailbox: EmailAddress; person: EmailAddress }
const Change: Schema<Change>
function planChanges(desired: DesiredState, current: CurrentState): readonly Change[]
```

Order of the result: `AddDomain`, `AddPerson`, `RenamePerson`, `AddMailbox`, `RestoreMailbox`, `GrantAccess`, `RevokeAccess`, `ArchiveMailbox`, `RemovePerson`, `RemoveDomain`. Within one tag, alphabetical.

- [ ] **Step 1: Write failing tests**, each comparing the whole array:
  - empty current, example desired → 1 `AddDomain`, 2 `AddPerson`, 2 `AddMailbox`, 3 `GrantAccess`.
  - current equals desired → `[]`.
  - mailbox removed from desired → one `ArchiveMailbox` and a `RevokeAccess` per person; no `RemoveDomain`.
  - archived mailbox that is desired again → `RestoreMailbox`, not `AddMailbox`.
  - archived mailbox that is not desired → `[]`.
  - domain removed → `ArchiveMailbox` for each of its active mailboxes, then `RemoveDomain`.
  - person removed → `RevokeAccess` for each of their mailboxes, then `RemovePerson`.
- [ ] **Step 2:** Run `bun test packages/core/src/changes.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement `planChanges` and the `Change` schema.
- [ ] **Step 4:** Run the test. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(core): plan changes between desired and current state`.

---

### Task 5: Database and storage (`apps/api`)

**Files:**
- Create: `apps/api/migrations/0001_initial.sql`
- Create: `apps/api/src/database/test-database.ts`, `directory-repository.ts`, `thread-repository.ts`, with tests
- Create: `apps/api/src/storage/raw-mail-store.ts`

**Interfaces:**
- Consumes: types from Tasks 2 to 4.
- Produces:

Tables (all timestamps are ISO strings):

```
domains(name PK, state)                       state: 'pending' | 'active'
mailboxes(address PK, domain, state)          state: 'active' | 'archived'
people(email PK, name)
mailbox_access(mailbox_address, person_email, PK both)
threads(id PK, mailbox_address, subject, last_message_at, is_read, is_archived)
messages(id PK, thread_id, mailbox_address, state, rfc_message_id, in_reply_to, references_json,
         from_address, from_name, to_json, cc_json, subject, text, html, raw_key, is_parsed,
         authentication_json, provider_message_id, failure_reason, created_by, created_at, sent_at,
         UNIQUE(mailbox_address, rfc_message_id))
attachments(id PK, message_id, filename, content_type, size_in_bytes, storage_key)
messages_search  FTS5(subject, from_address, from_name, text), kept in step by triggers
```

```ts
// test-database.ts
const TestDatabase: Layer<SqlClient>   // in-memory @effect/sql-sqlite-bun with 0001_initial.sql applied

// directory-repository.ts
class DirectoryRepository extends Effect.Service ... {
  applyChanges(changes: readonly Change[]): Effect<void, SqlError>     // one transaction
  currentState(): Effect<CurrentState, SqlError>
  findActiveMailbox(address: EmailAddress): Effect<Option<{ address: EmailAddress }>, SqlError>
  mailboxesFor(person: EmailAddress): Effect<readonly { address: EmailAddress; unreadCount: number }[], SqlError>
  purgeMailbox(address: EmailAddress): Effect<readonly string[], MailboxNotArchived | SqlError>   // returns storage keys to delete
}

// thread-repository.ts
class ThreadRepository extends Effect.Service ... {
  findThread(id: ThreadId): Effect<Option<ThreadWithMessages>, SqlError>
  findThreadByRfcIds(mailbox: EmailAddress, rfcIds: readonly string[]): Effect<Option<ThreadId>, SqlError>
  listThreads(query: { cursor: string | null; filter: 'archived' | 'open' | 'unread'; mailbox: EmailAddress; search: string | null }): Effect<{ nextCursor: string | null; threads: readonly ThreadSummary[] }, SqlError>
  saveMessage(message: Message, extra: StoredMessageDetails): Effect<'duplicate' | 'stored', SqlError>
  setFlags(id: ThreadId, flags: { isArchived?: boolean; isRead?: boolean }): Effect<void, SqlError>
}

// raw-mail-store.ts
class RawMailStore extends Context.Tag ... {
  delete(keys: readonly string[]): Effect<void, StorageError>
  get(key: string): Effect<Option<ReadableStream>, StorageError>
  put(key: string, body: ReadableStream | Uint8Array): Effect<void, StorageError>
}
const RawMailStoreMemory: Layer<RawMailStore>     // for tests, a Map created per layer build
const RawMailStoreR2: (bucket: R2Bucket) => Layer<RawMailStore>
```

`AddDomain` inserts the domain as `active`, because the CLI posts mail changes only after routing is enabled (Task 11). The `pending` state is used when sending is not yet onboarded; `POST /api/admin/changes` leaves it alone.

- [ ] **Step 1:** Write `0001_initial.sql` and `TestDatabase`.
- [ ] **Step 2: Write failing repository tests**
  - `applyChanges` with the changes from Task 4's first case, then `currentState()` equals the example `CurrentState` with both mailboxes `active`.
  - `ArchiveMailbox` then `findActiveMailbox` returns `Option.none()`, and the mailbox's messages are still returned by `listThreads`.
  - `saveMessage` twice with the same `mailbox` and `rfc_message_id` returns `'stored'` then `'duplicate'` and one row exists.
  - `listThreads` returns at most 50, newest first, and `nextCursor` continues where it stopped.
  - `listThreads` with `search: 'payout'` returns only the thread whose message text contains it.
  - `purgeMailbox` on an active mailbox fails with `MailboxNotArchived`.
- [ ] **Step 3:** Run `bun test apps/api/src/database`. Expected: FAIL.
- [ ] **Step 4:** Implement the repositories and the two store layers.
- [ ] **Step 5:** Run the tests. Expected: PASS.
- [ ] **Step 6:** Commit: `feat(api): add database schema, repositories and raw mail store`.

---

### Task 6: Receiving mail (`apps/api`)

Read the spike findings for Step 2 of the spike before starting.

**Files:**
- Create: `apps/api/src/receiving/parse-mail.ts`, `receive-mail.ts`, with tests
- Create: `apps/api/src/receiving/fixtures/*.eml` (plain, HTML with attachment, no Message-ID, malformed)

**Interfaces:**
- Consumes: `DirectoryRepository`, `ThreadRepository`, `RawMailStore`, `normalizeRecipient`, `threadCandidates`, `displaySubject`.
- Produces:

```ts
type ReceiveOutcome =
  | { _tag: 'Rejected'; reason: string }
  | { _tag: 'Stored'; messageId: MessageId; threadId: ThreadId }
  | { _tag: 'AlreadyStored' }
function receiveMail(input: { raw: Uint8Array; recipient: string; receivedAt: Date }):
  Effect<ReceiveOutcome, StorageError | SqlError, DirectoryRepository | RawMailStore | ThreadRepository>
```

The Worker's `email()` handler (Task 9) calls `message.setReject(reason)` on `Rejected`, and on a failed Effect signals a temporary failure in the way the spike found.

- [ ] **Step 1: Write failing tests** against `TestDatabase` and `RawMailStoreMemory`, seeded with the example config:
  - plain mail to `Hello+News@Acme.Dev` → `Stored`; one thread with subject from the fixture; one message row with state `received`, `is_parsed` 1; the raw bytes are in the store under `raw_key`.
  - mail to `nobody@acme.dev` → `{ _tag: 'Rejected', reason: 'No such mailbox: nobody@acme.dev' }`; nothing stored.
  - mail to an archived mailbox → same rejection with its address.
  - a reply whose `In-Reply-To` matches a stored message → same `threadId`; thread `is_read` 0 and `is_archived` 0.
  - a reply with the same subject but no matching headers → a new thread.
  - the same raw message received twice → `Stored` then `AlreadyStored`; one message row.
  - no `Message-ID`, no subject → `Stored`, thread subject `(no subject)`; receiving it twice stores it twice.
  - malformed body → `Stored` with `is_parsed` 0 and the raw bytes kept.
  - HTML mail with one attachment → one attachment row with filename, content type and size; bytes in the store.
  - the store fails on `put` → the Effect fails with `StorageError` and no rows exist.
  - `Authentication-Results` header present → stored in `authentication_json` as `{ dkim, dmarc, spf }`.
- [ ] **Step 2:** Run `bun test apps/api/src/receiving`. Expected: FAIL.
- [ ] **Step 3:** Implement `parseMail` with postal-mime and `receiveMail`. Order: look up mailbox, put raw in the store, parse, write rows in one transaction.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(api): receive and store inbound mail`.

---

### Task 7: Identity and reading (`apps/api`)

**Files:**
- Create: `apps/api/src/identity/identity.ts`, `access-jwt.ts`, with tests
- Create: `apps/api/src/reading/reading-api.ts`, `reading-handlers.ts`, `reading-handlers.test.ts`
- Create: `apps/api/src/api.ts` (the `HttpApi` definition that later tasks extend)

**Interfaces:**
- Produces:

```ts
type Caller = { _tag: 'DeployClient' } | { _tag: 'Person'; email: EmailAddress }
class Identity extends Context.Tag ... { caller(request: HttpServerRequest): Effect<Caller, NotSignedIn> }
const IdentityAccess: (settings: { audience: string; deployClientId: string; teamDomain: string }) => Layer<Identity>
const IdentityFixed: (caller: Caller) => Layer<Identity>   // tests
```

Endpoints, all JSON, all requiring a `Person` with access to the mailbox the resource belongs to:

```
GET  /api/me                                   → { email, mailboxes: [{ address, unreadCount }], name }
GET  /api/mailboxes/:address/threads?cursor&filter&search
                                               → { nextCursor, threads: [{ id, isRead, lastMessageAt, participants, subject }] }
GET  /api/threads/:id                          → { id, isArchived, isRead, mailbox, messages: [...], subject }
POST /api/threads/:id/flags   { isArchived?, isRead? }   → 204
GET  /api/attachments/:id                      → bytes, Content-Disposition: attachment
GET  /api/messages/:id/raw                     → message/rfc822 bytes
```

Errors are `{ message }` with status 401, 403 or 404. The 403 message is the spec's "You do not have access to <address>. Ask the owner to add you to that mailbox in mail.config.ts."

- [ ] **Step 1: Write failing tests** that call the built `HttpApi` handler with a `Request`, using `IdentityFixed`:
  - Chris gets `/api/me` → whole body with both mailboxes and unread counts.
  - Sam requests threads of `billing@acme.dev` → 403 with the exact message.
  - Sam requests a thread id that lives in `billing@acme.dev` → 403.
  - unknown thread id → 404 `{ message: 'This thread no longer exists. Go back to the mailbox and refresh.' }`.
  - `filter=unread` returns only unread threads; `POST flags { isRead: true }` then drops it from the list and lowers `unreadCount` in `/api/me`.
  - a person who signs in but is not in `people` → 403 `{ message: 'chris@other.com is not listed under people in mail.config.ts. Ask the owner to add you.' }`.
  - `access-jwt.test.ts`: a token signed by a test key with the right audience → `Person`; wrong audience, expired, or bad signature → `NotSignedIn`; a service token whose client id equals `deployClientId` → `DeployClient`.
- [ ] **Step 2:** Run `bun test apps/api/src/identity apps/api/src/reading`. Expected: FAIL.
- [ ] **Step 3:** Implement with `@effect/platform` `HttpApi`. `IdentityAccess` reads `Cf-Access-Jwt-Assertion`, fetches the team's signing keys with a timeout and caches them in a bounded cache with a TTL.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(api): add sign-in check and reading endpoints`.

---

### Task 8: Composing and sending (`apps/api`)

Read the spike findings on sending and bounces before starting.

**Files:**
- Create: `apps/api/src/sending/mail-sender.ts`, `sending-api.ts`, `sending-handlers.ts`, `sending-handlers.test.ts`
- Modify: `apps/api/src/api.ts`

**Interfaces:**
- Consumes: `queueDraft`, `markSent`, `markFailed`, `retryFailed`, `ThreadRepository`, `RawMailStore`, `Identity`.
- Produces:

```ts
interface OutgoingMail {
  attachments: readonly { content: Uint8Array; contentType: string; filename: string }[]
  cc: readonly EmailAddress[]
  from: { address: EmailAddress; name: string }
  inReplyTo: string | null
  references: readonly string[]
  subject: string
  text: string
  to: readonly EmailAddress[]
}
class SendFailed extends Schema.TaggedError<SendFailed>()('SendFailed', { reason: Schema.String }) {}
class MailSender extends Context.Tag ... { send(mail: OutgoingMail): Effect<{ providerMessageId: string }, SendFailed> }
const MailSenderCloudflare: (binding: SendEmail) => Layer<MailSender>
const MailSenderRecording: Layer<MailSender | SentMailLog>   // tests
```

```
POST /api/mailboxes/:address/attachments   (bytes)                                  → { id }
POST /api/mailboxes/:address/drafts  { attachmentIds, cc, replyToMessageId?, subject, text, to }  → Draft
PUT  /api/drafts/:id                 same body                                      → Draft
POST /api/drafts/:id/send                                                           → SentMessage | FailedMessage
POST /api/messages/:id/retry                                                        → SentMessage | FailedMessage
```

- [ ] **Step 1: Write failing tests** with `MailSenderRecording`:
  - Chris sends a new message from `hello@acme.dev` → the sender received exactly one `OutgoingMail` with `from: { address: 'hello@acme.dev', name: 'Chris' }`, `inReplyTo: null`; the stored message is `sent` with the returned `providerMessageId` in `rfc_message_id`; a new thread exists and is read.
  - a reply with `replyToMessageId` → `inReplyTo` equals the original's `rfc_message_id`, `references` is the original's references plus that id, subject defaults to `Re: <subject>` without doubling `Re:`, and the message joins the same thread.
  - an inbound reply to that sent message (through `receiveMail`) lands in the same thread.
  - Sam drafts from `billing@acme.dev` → 403 with the access message.
  - send is called twice on one draft → the sender was called once and both responses are the same `SentMessage`.
  - the sender fails with reason `mailbox full` → response and row are `failed` with `failure_reason`, and the body `message` is `The message to sam@lee.co was not sent: mailbox full. It is saved under Failed. Open it and choose Retry.`
  - retry on that message with a working sender → `sent`.
  - retry on a `sent` message → 409 `{ message: 'This message was already sent.' }`.
  - 62 recipients → 422 with the spec's message, sender not called.
  - the sender reports the daily quota error → `failed` with the spec's "daily sending limit" message.
- [ ] **Step 2:** Run `bun test apps/api/src/sending`. Expected: FAIL.
- [ ] **Step 3:** Implement. The move from `draft` to `queued` is a single conditional `UPDATE ... WHERE state = 'draft'`; a caller that loses the race returns the current message. `MailSenderCloudflare` wraps the binding with a 30 second timeout and maps its error codes to `SendFailed`.
- [ ] **Step 4:** If the spike found a way to read bounces, add `markBounced(providerMessageId, reason)` behind whatever trigger the spike found, with a test that a `sent` message becomes `failed`. If not, skip this step and leave the spec's known gap.
- [ ] **Step 5:** Run the tests. Expected: PASS.
- [ ] **Step 6:** Commit: `feat(api): compose, send and retry mail`.

---

### Task 9: Administration endpoints and Worker entry (`apps/api`)

**Files:**
- Create: `apps/api/src/administration/administration-api.ts`, `administration-handlers.ts`, `administration-handlers.test.ts`
- Create: `apps/api/src/worker.ts`, `apps/api/wrangler.jsonc`
- Modify: `apps/api/src/api.ts`, `apps/api/package.json`

**Interfaces:**
- Consumes: `DirectoryRepository`, `Change`, `CurrentState`, `receiveMail`, every handler group.
- Produces, all requiring `Caller._tag === 'DeployClient'`:

```
GET    /api/admin/state                 → CurrentState
POST   /api/admin/changes  { changes }  → 204
DELETE /api/admin/mailboxes/:address    → { deletedMessages: number }
GET    /api/admin/version               → { version: string }
```

Worker bindings in `wrangler.jsonc`: `DATABASE` (D1), `MAIL_STORE` (R2), `SEND_EMAIL` (send_email), `ASSETS` (static assets from `../web/dist`, single-page-app fallback, `/api/*` runs the Worker first). Variables: `ACCESS_AUDIENCE`, `ACCESS_TEAM_DOMAIN`, `DEPLOY_CLIENT_ID`.

- [ ] **Step 1: Write failing tests**
  - a `Person` calls `/api/admin/state` → 403 `{ message: 'Only the deploy command can call this endpoint.' }`.
  - `DeployClient` posts the example changes, then `GET state` equals the example `CurrentState`.
  - a body that is not a list of valid `Change` values → 422 and nothing applied.
  - `DELETE` on an active mailbox → 409 `{ message: 'hello@acme.dev is still active. Remove it from mail.config.ts and deploy before purging.' }`.
  - `DELETE` on an archived mailbox with two messages → `{ deletedMessages: 2 }`, no rows left for it, and its keys are gone from the store.
- [ ] **Step 2:** Run `bun test apps/api/src/administration`. Expected: FAIL.
- [ ] **Step 3:** Implement the handlers.
- [ ] **Step 4:** Write `worker.ts` exporting `fetch` and `email`. Build the layers once per isolate from `env`. `email()` reads the raw stream with a 25 MiB cap, calls `receiveMail`, and maps the outcome as described in Task 6.
- [ ] **Step 5:** Run `bunx wrangler deploy --dry-run` in `apps/api`. Expected: the bundle builds.
- [ ] **Step 6:** Run `bun run check && bun run test`. Expected: PASS.
- [ ] **Step 7:** Commit: `feat(api): add administration endpoints and Worker entry`.

---

### Task 10: `mailbox plan` (`packages/cli`)

**Files:**
- Create: `packages/cli/src/bin.ts`, `load-config.ts`, `plan.ts`, `render.ts`
- Create: `packages/cli/src/cloudflare/cloudflare-client.ts`, `cloudflare-state.ts`
- Tests next to `load-config.ts`, `plan.ts`, `render.ts`

**Interfaces:**
- Consumes: `validateMailConfig`, `desiredState`, `planChanges`, `Change`, admin endpoints from Task 9, API calls recorded in the spike findings.
- Produces:

```ts
function loadConfig(path: string): Effect<MailConfig, ConfigError>   // default path './mail.config.ts'

interface DomainSetup {
  catchAllPointsToWorker: boolean
  domain: DomainName
  foreignMxHosts: readonly string[]
  foreignRoutingRuleCount: number
  routingEnabled: boolean
  sendingOnboarded: boolean
  zoneId: string | null
}
type CloudflareChange =
  | { _tag: 'EnableRouting'; domain: DomainName }
  | { _tag: 'OnboardSending'; domain: DomainName }
  | { _tag: 'RemoveCatchAll'; domain: DomainName }
  | { _tag: 'SetCatchAll'; domain: DomainName }
  | { _tag: 'UpdateAccessPolicy'; add: readonly EmailAddress[]; remove: readonly EmailAddress[] }

class DeployBlocked extends Schema.TaggedError<DeployBlocked>()('DeployBlocked', { message: Schema.String }) {}

class Cloudflare extends Context.Tag ... {   // one method per API call; CloudflareLive and CloudflareFake layers
  accessPolicyEmails(): Effect<readonly EmailAddress[], CloudflareError>
  domainSetup(domain: DomainName): Effect<DomainSetup, CloudflareError>
  ...
}

interface DeployPlan { app: 'deploy' | 'unchanged'; cloudflare: readonly CloudflareChange[]; mail: readonly Change[] }
function buildPlan(config: MailConfig, options: { takeOver: boolean }): Effect<DeployPlan, CloudflareError | DeployBlocked, Cloudflare | MailboxApi>
function renderPlan(plan: DeployPlan): string
```

Environment: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`. `mailbox plan` exits 0 and prints `renderPlan`. An empty plan prints `No changes. Everything matches mail.config.ts.`

- [ ] **Step 1: Write failing tests** with `CloudflareFake` and a fake `MailboxApi`:
  - nothing deployed, example config → `app: 'deploy'`, `EnableRouting`, `OnboardSending`, `SetCatchAll` for `acme.dev`, `UpdateAccessPolicy` adding both emails, and the eight mail changes.
  - everything in place → `{ app: 'unchanged', cloudflare: [], mail: [] }`.
  - `zoneId: null` → `DeployBlocked` with the spec's "is not a zone in this Cloudflare account" message.
  - `foreignMxHosts: ['aspmx.l.google.com']`, `foreignRoutingRuleCount: 2`, `takeOver: false` → `DeployBlocked` with the spec's "Existing mail setup" message. With `takeOver: true` → a plan.
  - the fake returns a permission error → the spec's "cannot edit Email Routing" message.
  - `renderPlan` on the first plan → an exact multi-line string, one line per change, `+` for additions and `-` for removals, grouped by domain.
  - `loadConfig` on a missing file → `ConfigError` `No mail.config.ts found in <directory>. Create one that default-exports defineMail({ ... }).`
- [ ] **Step 2:** Run `bun test packages/cli`. Expected: FAIL.
- [ ] **Step 3:** Implement. `CloudflareLive` uses `@effect/platform` `HttpClient` with a 30 second timeout per call.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(cli): add mailbox plan`.

---

### Task 11: `mailbox deploy` and `mailbox purge` (`packages/cli`)

Read the spike findings on sending-domain onboarding and Access before starting.

**Files:**
- Create: `packages/cli/src/deploy.ts`, `purge.ts`, `cloudflare/first-run.ts`, with tests
- Modify: `packages/cli/src/bin.ts`, `packages/cli/package.json` (`bin: { mailbox: ... }`, build script that copies the built Worker bundle, web assets, migrations and `wrangler.jsonc` into `packages/cli/bundle/`)

**Interfaces:**
- Consumes: `buildPlan`, `renderPlan`, `Cloudflare`, `MailboxApi`.
- Produces:

```ts
function deploy(config: MailConfig, options: { takeOver: boolean }): Effect<DeployPlan, CloudflareError | DeployBlocked, Cloudflare | MailboxApi | Wrangler>
function purge(address: EmailAddress, options: { confirmedAddress: string }): Effect<{ deletedMessages: number }, PurgeRefused, MailboxApi>
```

Order inside `deploy`: build the plan; print it; first-run setup if the app is missing (create D1 and R2, create the Access application on `app.hostname` with a one-month session, create the service token and store its id and secret in `.mailbox/credentials.json`, which is added to `.gitignore`); run migrations; `wrangler deploy` if `app` is `deploy`; apply Cloudflare changes; post mail changes. Each step is safe to run again.

- [ ] **Step 1: Write failing tests** with the fakes recording calls in order:
  - first deploy of the example config → the recorded call order matches the order above, and a second `buildPlan` against the fakes' new state is empty.
  - a blocked plan → nothing is called.
  - the account is not on Workers Paid when onboarding sending → routing and mail changes are still applied, and the result carries the spec's "Sending mail needs the Workers Paid plan" message as a warning.
  - sending onboarding needs the dashboard (only if the spike found this) → the CLI prints the link, polls until `sendingOnboarded` is true, and gives up after 10 minutes with `acme.dev is not verified for sending yet. Finish the step at <link>, then run deploy again.`
  - a mail change post fails → the error names the step and says `Run deploy again. Steps already applied are skipped.`
  - `purge` with `confirmedAddress` different from `address` → `PurgeRefused` `Type the full address hello@acme.dev to confirm. Nothing was deleted.`
  - `purge` on an archived mailbox → the API's count is returned.
- [ ] **Step 2:** Run `bun test packages/cli`. Expected: FAIL.
- [ ] **Step 3:** Implement. `Wrangler` is a small service that runs the `wrangler` binary against `packages/cli/bundle/`.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(cli): add mailbox deploy and purge`.

---

### Task 12: Web UI shell, mailboxes and thread list (`apps/web`, `packages/ui`)

Use the `frontend-design` skill for the visual work. Mobile first.

**Files:**
- Create: `apps/web/index.html`, `vite.config.ts`, `src/main.tsx`, `src/app.tsx`, `src/styles.css`
- Create: `apps/web/src/api/client.ts`, `queries.ts`
- Create: `apps/web/src/mailboxes/mailbox-switcher.tsx`, `thread-list.tsx`, `thread-list-item.tsx`, `use-unread-title.ts`, with tests
- Create: `packages/ui/src/*` (shadcn components as they are needed)

**Interfaces:**
- Consumes: reading endpoints from Task 7.
- Produces: routes `/` (redirects to the first mailbox), `/:address`, `/:address/:threadId`, `/:address/compose`. `apiFetch<T>(path, init): Promise<T>` that throws `ApiError { message, status }` and, when the response is an Access login redirect, reloads the page so the reader signs in again.

Layout follows the sketch in the spec: on a phone one pane at a time with the mailbox switcher on top and Compose at the bottom; from `md` up, three panes.

- [ ] **Step 1: Write failing component tests** (RTL, happy-dom, `fetch` mocked):
  - the switcher lists mailboxes grouped by domain with unread counts, and choosing one navigates to `/:address`.
  - the thread list shows sender, subject and time for each thread, marks unread ones, and loads the next page when the reader reaches the end.
  - typing in search requests `search=<text>` after a 300 ms pause.
  - the Archived filter requests `filter=archived`.
  - an empty mailbox shows `No mail in hello@acme.dev yet.`
  - a failed request shows the API's `message` and a `Try again` button.
  - `useUnreadTitle` sets `document.title` to `(3) Mailbox` when the unread total is 3 and `Mailbox` when it is 0.
- [ ] **Step 2:** Run `bun test apps/web`. Expected: FAIL.
- [ ] **Step 3:** Implement with React Router, TanStack Query (refetch `/api/me` and the open thread list every 60 seconds while the tab is visible), Tailwind and shadcn.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Run `bun run build` in `apps/web`. Expected: `dist/` is produced.
- [ ] **Step 6:** Commit: `feat(web): add mailbox switcher and thread list`.

---

### Task 13: Thread view, compose and reply (`apps/web`)

**Files:**
- Create: `apps/web/src/threads/thread-view.tsx`, `message-card.tsx`, `html-frame.tsx`, `compose-form.tsx`, `attachment-list.tsx`, with tests

**Interfaces:**
- Consumes: reading endpoints (Task 7) and sending endpoints (Task 8).

- [ ] **Step 1: Write failing component tests**
  - opening an unread thread posts `flags { isRead: true }`.
  - a received HTML message renders in an `iframe` with `sandbox=""` (no `allow-scripts`) and `srcdoc`, in which every remote `img` `src` is removed; pressing `Show images` restores them.
  - a message with `isParsed: false` shows `This message could not be displayed.` and a `Download original` link to `/api/messages/:id/raw`.
  - SPF, DKIM and DMARC results show as passed or failed.
  - Reply opens the form with `to` set to the sender and the subject prefixed `Re:`; submitting posts a draft with `replyToMessageId`, then sends it, and the new message appears in the thread.
  - the From field lists only the reader's mailboxes.
  - submitting with no recipient shows `Add at least one recipient before sending.` and posts nothing.
  - Send is disabled while a send is in flight.
  - a `failed` message shows its reason and a `Retry` button that posts to `/retry`.
  - an attachment over the limit shows the spec's 25 MiB message.
  - Archive posts `flags { isArchived: true }` and returns to the list.
- [ ] **Step 2:** Run `bun test apps/web`. Expected: FAIL.
- [ ] **Step 3:** Implement with React Hook Form. The draft is saved with `PUT /api/drafts/:id` two seconds after the last keystroke.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Run `bun run check && bun run lint && bun run test && bun run build` at the root. Expected: PASS.
- [ ] **Step 6:** Commit: `feat(web): add thread view, compose and reply`.

---

### Task 14: Usage repo and end-to-end check

Needs from Chris: the domain to use and where the second repo should live.

**Files:**
- Create (second repo): `package.json`, `mail.config.ts`, `.gitignore`, `README.md`

- [ ] **Step 1:** Create the second repo. Link `@mailbox/core` and `@mailbox/cli` with `bun link`. Write `mail.config.ts` for the real domain.
- [ ] **Step 2:** Run `bunx mailbox plan`, check the output with Chris, then `bunx mailbox deploy`. Run `bunx mailbox plan` again. Expected: `No changes. Everything matches mail.config.ts.`
- [ ] **Step 3:** Walk through steps 2 to 7 of "End to end on a real spare domain" in the spec's Verification section. Record each result.
- [ ] **Step 4:** Fix what fails, with a test for each fix in the owning package.
- [ ] **Step 5:** Write the root `README.md`: what it is, the config example, the two commands, the required token scopes, known gaps (no spam filter, no notifications, and bounces if the spike found no way to read them).
- [ ] **Step 6:** Commit: `docs(repo): add README and usage notes`.
