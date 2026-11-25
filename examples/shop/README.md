# Example: shop

A small app that sends a welcome mail through Courier Crow with `@couriercrow/client/react` and a React Email template. An app that sends only `html` and `text` imports from `@couriercrow/client` and needs no React.

1. Add the app to `mail.config.ts` and deploy:

   ```ts
   apps: {
     shop: { domain: 'acme.dev', senders: ['no-reply'], viewers: ['chris'] }
   }
   ```

2. `bunx couriercrow deploy`, run in the config folder, prints `COURIER_CROW_URL`, `COURIER_CROW_CLIENT_ID` and `COURIER_CROW_CLIENT_SECRET` once. Put them in `.env` in this folder.

3. Send:

   ```bash
   bun send.tsx kim@example.com
   ```

The template is in `emails/welcome.tsx`. Running the script again with the same address prints the first result and sends nothing: the idempotency key is `welcome-<address>`.

The mail shows up in the web app under **Sent by apps → shop** for the people listed as viewers.

## A series

`enroll.tsx` enrols a person in a series of three mails: a welcome now, tips after 3 days and a check-in after 7 days.

1. Give the app series settings, name the provider, and deploy:

   ```ts
   apps: {
     shop: {
       domain: 'acme.dev',
       senders: ['no-reply', 'hello'],
       series: { from: 'hello', postalAddress: 'Acme, 1 Main St, Dublin' },
       viewers: ['chris']
     }
   },
   series: { provider: 'resend' }
   ```

2. Store the Resend API key once, from the config folder: `bunx couriercrow set-secret RESEND_API_KEY`.

3. Enrol, and cancel:

   ```bash
   bun enroll.tsx kim@example.com
   bun enroll.tsx kim@example.com cancel
   ```

Running the script again with the same address gives the same enrolment: the key is `onboarding-<address>`. The enrolment shows up under **Sent by apps → shop → Series**.
