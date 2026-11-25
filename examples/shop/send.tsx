// The /react entry takes React Email templates. An app that sends only html
// and text imports from '@couriercrow/client' and needs no React.
import { createMailClient } from '@couriercrow/client/react'

import { Welcome } from './emails/welcome'

// The three values bunx couriercrow deploy printed for this app.
const mail = createMailClient({
  clientId: process.env['COURIER_CROW_CLIENT_ID'],
  clientSecret: process.env['COURIER_CROW_CLIENT_SECRET'],
  url: process.env['COURIER_CROW_URL']
})

const to = process.argv[2] ?? 'kim@example.com'

const result = await mail.send({
  from: 'no-reply@acme.dev',
  // One key per message. Running this again with the same address sends
  // nothing new and prints the first result.
  idempotencyKey: `welcome-${to}`,
  subject: 'Welcome to Acme',
  template: <Welcome name="Kim" url="https://acme.dev/sign-in" />,
  templateName: 'welcome',
  to
})

if (result.state === 'failed') {
  console.error(result.notice)
  process.exit(1)
}

console.log(`Message ${result.id} is ${result.state}.`)
