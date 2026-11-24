# Example: shop

A small app that sends a welcome mail through Mailbox with `@mailbox/client` and a React Email template.

1. Add the app to `mail.config.ts` and deploy:

   ```ts
   apps: {
     shop: { domain: 'acme.dev', senders: ['no-reply'], viewers: ['chris'] }
   }
   ```

2. `mailbox deploy` prints `MAILBOX_URL`, `MAILBOX_CLIENT_ID` and `MAILBOX_CLIENT_SECRET` once. Put them in `.env` in this folder.

3. Send:

   ```bash
   bun send.tsx kim@example.com
   ```

The template is in `emails/welcome.tsx`. Running the script again with the same address prints the first result and sends nothing: the idempotency key is `welcome-<address>`.

The mail shows up in the web app under **Sent by apps → shop** for the people listed as viewers.
