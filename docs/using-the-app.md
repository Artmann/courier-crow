# Using the web app

Open `https://<app.hostname>` in a browser.

## Signing in

Cloudflare Access asks who you are before the app loads, with the login methods set up in Zero Trust (see [Set up Zero Trust](../README.md#2-set-up-zero-trust)). Sessions last a month. When a session ends, the app reloads and Access asks again.

If you sign in with an email that is not in the config, the app says `<email> is not listed under people in mail.config.ts. Ask the owner to add you.`

## Mailboxes

The sidebar lists the conversations of all your mailboxes together, newest first, and names the mailbox each one came to, with the icon of its domain's website (the app asks that website for it; without one, the first letter of the mailbox). Choose one or more mailboxes under Filter to see only theirs; Only beside a mailbox chooses that one and none of the others. An archived mailbox is marked archived there. The browser tab shows how many conversations are unread.

While no conversation is open, the space beside the list shows how many are unread and the main keyboard shortcuts; before the first mail, it shows the addresses you can send one to. On a phone the list fills the screen, and an open conversation takes its place.

## Reading

Filter switches between Inbox, Unread and Archived, and can keep only conversations with an attachment. Sort orders them by newest, oldest or sender. Search looks in the mail itself, not only at senders and subjects. The filters, the sort order and the search are part of the page's address, so you can bookmark them.

Open a conversation to read it. It opens at the newest message; the ones before it show one line each until you press them. Reply is at the top, and on a phone at the bottom of the screen. Each message shows its sender and time; Details shows From, To, Cc, the date and the SPF, DKIM and DMARC results. A message that failed these checks shows a warning that it may not be from its sender; this needs `app.authenticationHost` in `mail.config.ts` (see [troubleshooting](troubleshooting.md)). Attachments are listed under the message with their size and can be downloaded. From 1,400 pixels wide, a panel beside the conversation shows what you wrote with this person before: when the first mail was, how many went each way and your latest other conversations with them. When the conversation has more than one message, it lists all its attachments too. HTML mail is shown in a sandbox, and shrunk to fit when it is wider than the screen (Show full size undoes that); mail that its sender centred starts at the left, like the rest of the conversation; images from the internet are shown. A conversation has Archive (or Move to inbox) and Mark unread. Both show at once and are taken back if the server refuses them. After Archive the next conversation opens, and Undo is offered.

Showing an image can tell the sender that, when and roughly where the mail was read. To block images, turn off **Show images in mail** under Settings at the top of the list, or choose Block images in mail in the command menu. The choice counts for that browser. Each message with blocked images then has a Show images button.

The app looks for new mail once a minute, and when you come back to its tab.

## Keyboard shortcuts

| Key | What it does |
|---|---|
| `⌘K` or `Ctrl K` | Open the command menu: every command, and every loaded conversation by subject or sender |
| `J` or `↓`, `K` or `↑` | Next and previous conversation |
| `/` | Search |
| `C` | Compose |
| `R` | Reply |
| `E` | Archive, or move to the inbox |
| `U` | Mark read or unread |
| `F`, `S` | Filter, sort |

The app follows the light or dark theme of your system. Switch theme in the command menu changes it for that browser.

## Replying and writing

Reply opens a form under the conversation, addressed to the sender (or to the message's Reply-To address when it has one). Compose writes a new message; choose the mailbox it is sent from in From. You can attach files with Attach files or by dropping them on the form, up to 18 MiB of files in total (Cloudflare counts attachments at their encoded size, which is about a third larger).

## Drafts

What you type is saved as a draft as you go. Drafts are shared: everyone in the mailbox sees them in the conversation, can open them with Edit draft, send them or discard them. The person who presses Send is the sender. Save draft closes the form and keeps the draft; Discard deletes it, after asking when it has text or an attachment. If a save fails, the app keeps your text in the browser tab and offers Reopen draft and Discard. A tab keeps up to 10 such drafts.

## What Sent means

After Send, the app says `Sent. Cloudflare accepted it for delivery. If it bounces, this conversation becomes unread and says so.` A sent message carries a Sent label. It means Cloudflare took the message; it does not mean it arrived.

When Cloudflare reports a problem later, the label changes and a notice on the message names each recipient it is about, with what their server answered:

- **Not delivered**: at least one recipient did not get the message. Their server refused it, or Cloudflare blocks mail to them because earlier mail bounced or was marked as spam.
- **Marked as spam**: the message arrived, and a recipient marked it as spam. Cloudflare then blocks mail to that address.

The conversation becomes unread and leaves the archive, so it shows up where you look. Mail sent before this was set up shows nothing. After you add a domain, it takes about 10 minutes before its problems are reported.

## Failed and uncertain sends

A send that Cloudflare refused is shown in the conversation with the reason and a Retry button. When the reason is that Cloudflare blocks an address, Retry works only after the block ends. A send whose outcome is unknown (a timeout, a network error) says `We could not confirm that the message to <address> was sent. Check with the recipient before sending it again.` and offers Send again, which asks first, because the message may arrive twice.

A message that stays at Sending… for more than 5 minutes shows `This message has been sending for a while. It may or may not have been sent.` with Stop waiting. That marks it as failed and uncertain, so you can check with the recipient and send it again.

## Archived mailboxes

A mailbox you remove from the config is archived: its mail stays and its people can still read it, but nothing can be written, sent or discarded in it, and new mail to it bounces.

## Placeholders

A part you still have to write can be marked as `{{firstName}}`, or any other `{{…}}`. It is highlighted, with `Fill in the highlighted parts before sending.` under the text. While any `{{…}}` is left, Send asks `This message still contains {{firstName}}. Send it anyway?`

## What is stored about people

For every outside address, Courier Crow keeps what the mail itself holds: the address and the name their mail gave. Nothing else is collected about them. It stays until the mailbox is purged (`bunx couriercrow purge`), which removes the mail of that mailbox and any contact statuses, notes and snippets stored earlier.

## The volume notice

When a mailbox has written to 20 or more new addresses today (UTC), compose shows `This mailbox has written to <n> new people today. Cloudflare's mail sending is not meant for bulk cold mail; many of these in a day can get sending suspended.` Cloudflare's sending is for transactional and one-to-one mail, and an account that sends a lot of mail to people who never wrote first can lose sending for every mailbox. The notice does not stop you: you decide.
