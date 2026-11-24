# Slice 4: outreach helpers

## Context

The owner does outreach by hand: a handful of personal mails a day from a project mailbox, to people who have not written first. Slice 1 already sends those as normal mail. What is missing is the small help around it: reusable text, and a record of who was contacted and who answered. Automated cold sequences stay out of scope by the owner's earlier decision.

The owner asked to build without design questions, so every choice below is my call and can be reversed.

## Decisions (all my calls)

| Topic | Decision | Why |
|---|---|---|
| Snippets | Saved pieces of text per mailbox, written and edited in the web app, shared by everyone with access to that mailbox | People write them while working. Putting them in `mail.config.ts` would need a deploy to fix a typo. |
| Placeholders | `{{firstName}}`, `{{name}}`, `{{myName}}`, filled when the snippet is inserted and left visible if unknown | Enough for a personal opener. Nothing is filled silently at send time, so the writer sees exactly what goes out. |
| Contacts | One list per mailbox of every outside address the mailbox has sent to or received from, worked out from the stored mail | No separate data entry. It cannot drift from the mail. |
| Status and note | Each contact has a status the person sets (`none`, `contacted`, `replied`, `interested`, `not interested`, `customer`) and a free note | A record of where things stand. `replied` is also set automatically when mail arrives from someone we wrote to first. |
| Waiting for a reply | A filter: contacts whose last mail was ours and is older than a chosen number of days | The follow-up list. |
| Volume guard | A notice in compose when a mailbox has written to more than 20 new addresses today | Cloudflare's sending is not for bulk cold mail. A notice, not a block: the owner decides. |
| Export | Contacts as CSV | So the list is not locked in. |
| Reminders and automation | None | Hand-written outreach only. No notifications exist yet. |

## Goals, non-goals, anti-goals

**Goals**
- Insert a saved text into a mail in two keystrokes and adjust it before sending.
- See who a mailbox has contacted, who answered, and who is still waiting.
- Keep a note and a status per person.

**Non-goals**
- Prospect lists, imports, mail merge, scheduled or automatic follow-ups, tracking opens or clicks.
- A shared contact book across mailboxes.

**Anti-goals**
- Anything that sends mail without a person pressing Send.
- Contact data visible to people without access to that mailbox.

## Design

### Data (`apps/api`)
- `snippets(id, mailbox_address, name, text, created_by, updated_by, created_at, updated_at, UNIQUE(mailbox_address, name))`. Name at most 60 characters, text at most 10,000.
- `message_parties(message_id, mailbox_address, address, name, direction: 'to' | 'from', sent_or_received_at, counts)`: one row per outside address of a message, written by `saveMessage` before the message row (the message row stays the commit marker; the outcome of a send writes them after its guarded save). `sent_or_received_at` is the message's time and `counts` is 1 once the message row exists and is `sent` or `received`; `saveMessage` sets both from the message row once it is written. The contacts list, the CSV and today's count read only `message_parties` and `contact_notes`, through the index `(mailbox_address, counts, address, sent_or_received_at)`. The daily run removes party rows whose message row does not exist a day after their time. Addresses on the mailbox's own domain that are mailboxes of this deployment are not outside addresses. Existing messages are backfilled by one statement in the migration (nothing is deployed, so this is only for local data).
- `contact_notes(mailbox_address, address, status, note, updated_by, updated_at, PK(mailbox_address, address))`. Note at most 2,000 characters.
- Contacts are computed: grouped `message_parties` joined to messages, giving name (latest seen), first contact time, last sent, last received, counts, who wrote first, and the status and note.
- Automatic status: when a received message arrives from an address that has a `contacted` status, the status becomes `replied`. A status set by a person is otherwise never changed automatically.

### API
- `GET /api/mailboxes/:address/snippets`, `POST …/snippets { name, text }`, `PUT …/snippets/:id`, `DELETE …/snippets/:id`. Reading needs access; writing needs access and an active mailbox.
- `GET /api/mailboxes/:address/contacts?cursor&filter=all|waiting|replied|status:<status>&search&waitingDays` (50 per page; search on address and name), `GET …/contacts/:contactAddress` (the summary plus that person's threads, newest first, 50), `PUT …/contacts/:contactAddress { note?, status? }`.
- `GET /api/mailboxes/:address/contacts.csv` with the same filter and search, at most 10,000 rows, values escaped so a cell starting with `=`, `+`, `-` or `@` cannot run as a formula.
- `GET /api/mailboxes/:address/outreach-today` → `{ newAddressesToday: number }`, counted in UTC.
- Purge deletes snippets, parties and notes of the mailbox with the rest.

### Web
- Compose: typing `/` at the start of a line, or the `Snippets` button, opens a list filtered as you type; Enter inserts at the cursor with placeholders filled from the first recipient (`firstName` is the first word of their name) and `myName` from the signed-in person. Unknown placeholders stay as written and are highlighted in the form with the hint `Fill in the highlighted parts before sending.`; Send asks for confirmation while any `{{…}}` remains.
- `Snippets` page per mailbox: list, add, edit, delete with confirmation.
- `Contacts` page per mailbox (linked from the switcher next to the mailbox): table on desktop, cards on a phone; filters All, Waiting for reply (with a days selector, default 5), Replied, and by status; search; `Export CSV`.
- Contact page: name, address, status selector, note (saved with the same safeguards as drafts: two seconds after the last keystroke, on blur, on unmount and on `beforeunload`; unsaved text is kept across a session reload and offered back), counts, and their threads. A `Write` button opens compose with the address filled in.
- Thread view: next to an outside sender's name, a small link to their contact page, and the status if set.
- Compose shows `This mailbox has written to <n> new people today. Cloudflare's mail sending is not meant for bulk cold mail; many of these in a day can get sending suspended.` when `newAddressesToday` is 20 or more.

### Error messages

| Situation | Message |
|---|---|
| Snippet name taken | `A snippet named "<name>" already exists in this mailbox. Pick another name.` |
| Snippet too long | `A snippet can be at most 10,000 characters. This one has <n>.` |
| Note too long | `A note can be at most 2,000 characters.` |
| Unknown status | `"<value>" is not a status. Use none, contacted, replied, interested, not interested or customer.` |
| Contact not found | `<address> has not written to or been written from this mailbox.` |
| Unfilled placeholder on send | `This message still contains {{firstName}}. Send it anyway?` |
| Export too large | `This list has more than 10,000 contacts. Narrow it with a filter or search and export again.` |
| Snippet or note changed by someone else since it was opened (409; the `PUT` sends the `updatedAt` of the snippet, or the `noteUpdatedAt` of the contact, it last read) | `Someone else changed this while you were editing. Reload to see their version, then make your change again.` |

## Verification

- API tests on stored mail (through `receiveMail` and the send path): contacts appear with the right first-contact direction, counts and times; a reply flips `contacted` to `replied`; a manual status is kept; an outsider cannot read contacts or snippets; purge removes everything.
- CSV tests including formula-like cells and non-ASCII names.
- Web tests for inserting a snippet with filled and unfilled placeholders, the confirmation on Send, the contacts filters, and saving a note.
