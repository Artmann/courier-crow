// bun run demo
//
// Serves the API on http://localhost:8787 with made-up mail, signed in as
// Chris, so the web app runs without a Cloudflare account. The mail goes
// through the real receiving and sending code. It lives in memory: nothing is
// sent, and a restart starts over. Start the web app beside it with
// `bun run --cwd apps/web dev`.
import { DomainName, EmailAddress } from '@couriercrow/core'
import { Context, Effect, Layer, Schema } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'

import { DeliveryProblemQueries } from '../src/database/delivery-problem-queries'
import { DirectoryRepository } from '../src/database/directory-repository'
import { FindSiteIcon } from '../src/reading/site-icon'
import { receiveMail } from '../src/receiving/receive-mail'
import { sendDueSteps } from '../src/series/send-due-steps'
import { IdentityFixed } from '../src/testing/identity-fixed'
import { chris, sam, setupSeries, shop } from '../src/testing/series-world'
import { makeWebHandler } from '../src/web-handler'

const decodeDomain = Schema.decodeUnknownSync(DomainName)
const decodeEmail = Schema.decodeUnknownSync(EmailAddress)

const minute = 60_000
const hour = 60 * minute
const day = 24 * hour
const startedAt = Date.now()
const realNow = Date.now

const world = await setupSeries()

// Runs a step of the story in the past. Every time the API stores comes from
// Date.now().
async function ago<Value>(milliseconds: number, action: () => Promise<Value>): Promise<Value> {
  Date.now = () => startedAt - milliseconds

  try {
    return await action()
  } finally {
    Date.now = realNow
  }
}

async function call(
  caller: typeof chris,
  method: string,
  path: string,
  body?: unknown
): Promise<Record<string, unknown>> {
  const answer = await world.json(caller, method, path, body)

  if (answer.status >= 300) {
    throw new Error(`${method} ${path} answered ${answer.status}: ${JSON.stringify(answer.body)}`)
  }

  return answer.body
}

let received = 0

async function receive(mail: {
  ago: number
  attachment?: { name: string; sizeInBytes: number }
  from: string
  html?: string
  inReplyTo?: string
  subject: string
  text: string
  to: string
}) {
  received += 1

  const id = `demo-${received}@mail.example`
  const at = new Date(startedAt - mail.ago)
  const base64 = (text: string | Uint8Array) =>
    (Buffer.from(text).toString('base64').match(/.{1,76}/g) ?? []).join('\r\n')
  const part = (type: string, content: string | Uint8Array, extra: string[] = []) => [
    '--demo',
    `Content-Type: ${type}`,
    'Content-Transfer-Encoding: base64',
    ...extra,
    '',
    base64(content)
  ]
  const raw = [
    `From: ${mail.from}`,
    `To: ${mail.to}`,
    `Subject: ${mail.subject}`,
    `Message-ID: <${id}>`,
    `Date: ${at.toUTCString()}`,
    ...(mail.inReplyTo === undefined ? [] : [`In-Reply-To: <${mail.inReplyTo}>`]),
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="demo"',
    '',
    ...(mail.html === undefined
      ? part('text/plain; charset=utf-8', mail.text)
      : part('text/html; charset=utf-8', mail.html)),
    ...(mail.attachment === undefined
      ? []
      : part('application/pdf', new Uint8Array(mail.attachment.sizeInBytes), [
          `Content-Disposition: attachment; filename="${mail.attachment.name}"`
        ])),
    '--demo--',
    ''
  ].join('\r\n')

  const outcome = await world.run(
    receiveMail({
      raw: new TextEncoder().encode(raw),
      receivedAt: at,
      recipient: mail.to,
      sender: 'bounces@mail.example',
      trustedAuthenticationHost: null
    })
  )

  if (outcome._tag !== 'Stored') {
    throw new Error(`Could not store "${mail.subject}": ${outcome._tag}`)
  }

  return { id, messageId: outcome.messageId, threadId: outcome.threadId }
}

const markRead = (threadId: string) =>
  call(chris, 'POST', `/api/threads/${threadId}/flags`, { isRead: true })

async function reply(options: {
  ago: number
  as: typeof chris
  mailbox: string
  messageId: string
  subject: string
  text: string
  to: string
}) {
  await ago(options.ago, async () => {
    const draft = await call(options.as, 'POST', `/api/mailboxes/${options.mailbox}/drafts`, {
      attachmentIds: [],
      cc: [],
      replyToMessageId: options.messageId,
      subject: options.subject,
      text: options.text,
      to: [options.to]
    })

    await call(options.as, 'POST', `/api/drafts/${String(draft['id'])}/send`)
  })
}

// Mailboxes on a second domain, beside hello@ and billing@acme.dev.
await world.run(
  Effect.gen(function* () {
    const people = [decodeEmail('chris@example.com'), decodeEmail('sam@example.com')]
    const domain = decodeDomain('birdlog.example')
    const support = decodeEmail('support@birdlog.example')

    yield* (yield* DirectoryRepository).applyChanges([
      { _tag: 'AddDomain', domain },
      { _tag: 'AddMailbox', address: support, domain },
      ...people.map((person) => ({ _tag: 'GrantAccess' as const, mailbox: support, person })),
      {
        _tag: 'SetAppSenders',
        name: 'shop',
        senders: [decodeEmail('hello@acme.dev'), decodeEmail('no-reply@acme.dev')]
      }
    ])
  })
)

const older = await receive({
  ago: 24 * day,
  from: 'Maya Lindqvist <maya@fernstudio.example>',
  subject: 'Do you ship to Sweden?',
  text: 'Hi,\n\nQuick question before I order: do you ship to Sweden, and how long does it usually take?\n\nMaya',
  to: 'hello@acme.dev'
})
await reply({
  ago: 24 * day - 2 * hour,
  as: sam,
  mailbox: 'hello@acme.dev',
  messageId: older.messageId,
  subject: 'Re: Do you ship to Sweden?',
  text: 'Hi Maya,\n\nWe do! It usually takes four to six working days.\n\nSam',
  to: 'maya@fernstudio.example'
})
await markRead(older.threadId)

const newsletter = await receive({
  ago: 6 * day,
  from: 'Priya Nair <priya@smallbatch.example>',
  subject: 'Feature in our December issue',
  text: 'Hi team,\n\nWe are putting together a list of small tools we love and would like to include yours. Could you send two screenshots and one sentence about it?\n\nPriya',
  to: 'hello@acme.dev'
})
await reply({
  ago: 6 * day - 3 * hour,
  as: sam,
  mailbox: 'hello@acme.dev',
  messageId: newsletter.messageId,
  subject: 'Re: Feature in our December issue',
  text: 'Hi Priya,\n\nWe would love that. I will send the screenshots tomorrow.\n\nSam',
  to: 'priya@smallbatch.example'
})
await markRead(newsletter.threadId)

// This reply bounced.
await world.run(
  Effect.gen(function* () {
    const sql = yield* SqlClient
    const [sent] = yield* sql<{ provider_message_id: string }>`
      SELECT provider_message_id FROM messages
      WHERE subject = 'Re: Feature in our December issue'`

    if (sent === undefined) {
      throw new Error('The reply that bounces was not stored.')
    }

    yield* (yield* DeliveryProblemQueries).record({
      detail: '452 4.2.2 The recipient mailbox is full',
      isPermanent: false,
      kind: 'bounced',
      occurredAt: new Date(startedAt - 5 * day).toISOString(),
      providerMessageId: sent.provider_message_id,
      recipient: decodeEmail('priya@smallbatch.example')
    })
  })
)

const csv = await receive({
  ago: 3 * day,
  from: 'Tom Okafor <tom@okafor.example>',
  subject: 'Export my sightings as CSV',
  text: 'Hello,\n\nIs there a way to export all my sightings? I would like to open them in a spreadsheet.\n\nThanks,\nTom',
  to: 'support@birdlog.example'
})
await reply({
  ago: 3 * day - hour,
  as: chris,
  mailbox: 'support@birdlog.example',
  messageId: csv.messageId,
  subject: 'Re: Export my sightings as CSV',
  text: 'Hi Tom,\n\nYes: open Settings, then Export, and choose CSV. It includes every sighting with its date and place.\n\nChris',
  to: 'tom@okafor.example'
})
await markRead(csv.threadId)

const invoice = await receive({
  ago: 26 * hour,
  attachment: { name: 'invoice-2041.pdf', sizeInBytes: 84_200 },
  from: 'Northwind Hosting <billing@northwind.example>',
  html: `<div style="background:#f3f5f9;padding:32px 16px;font-family:Helvetica,Arial,sans-serif;color:#1f2937">
<table align="center" width="520" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:12px;padding:32px">
<tr><td style="font-size:14px;font-weight:bold;color:#0f766e">Northwind Hosting</td></tr>
<tr><td style="font-size:24px;font-weight:bold;padding:16px 0 4px">Your invoice is ready</td></tr>
<tr><td style="font-size:15px;line-height:24px;color:#4b5563">Thanks for being a customer. Invoice 2041 is attached to this mail and will be charged to your card on file.</td></tr>
<tr><td style="padding:24px 0"><table width="100%" cellpadding="8" style="font-size:15px;border-top:1px solid #e5e7eb">
<tr><td>Small server, 1 month</td><td align="right">$12.00</td></tr>
<tr><td>Backups</td><td align="right">$2.40</td></tr>
<tr><td style="font-weight:bold;border-top:1px solid #e5e7eb">Total</td><td align="right" style="font-weight:bold;border-top:1px solid #e5e7eb">$14.40</td></tr>
</table></td></tr>
<tr><td style="font-size:13px;color:#6b7280">Questions? Just reply to this mail.</td></tr>
</table></div>`,
  subject: 'Invoice 2041 from Northwind Hosting',
  text: '',
  to: 'billing@acme.dev'
})
await markRead(invoice.threadId)

const order = await receive({
  ago: 5 * hour,
  from: 'Maya Lindqvist <maya@fernstudio.example>',
  subject: 'Can I change the address on my order?',
  text: 'Hi again,\n\nI just ordered the large print (order 1183) but typed my old address. Can you still change it?\n\nThe right one is Björkgatan 4, 753 28 Uppsala.\n\nMaya',
  to: 'hello@acme.dev'
})
await reply({
  ago: 4 * hour,
  as: chris,
  mailbox: 'hello@acme.dev',
  messageId: order.messageId,
  subject: 'Re: Can I change the address on my order?',
  text: 'Hi Maya,\n\nNo problem, it had not shipped yet. I changed it to Björkgatan 4 and it goes out tomorrow.\n\nChris',
  to: 'maya@fernstudio.example'
})
await receive({
  ago: 40 * minute,
  attachment: { name: 'gift-note.pdf', sizeInBytes: 21_300 },
  from: 'Maya Lindqvist <maya@fernstudio.example>',
  inReplyTo: order.id,
  subject: 'Re: Can I change the address on my order?',
  text: 'Perfect, thank you!\n\nOne last thing: it is a gift. Could you put the attached note in the box and leave out the receipt?\n\nMaya',
  to: 'hello@acme.dev'
})

await receive({
  ago: 2 * hour,
  from: 'Elena Rossi <elena@rossi.example>',
  subject: 'Wrong bird in my photo',
  text: 'Hi,\n\nThe app says this is a house sparrow, but I am quite sure it is a tree sparrow (the brown cap!). Where can I correct it?\n\nElena',
  to: 'support@birdlog.example'
})
await receive({
  ago: 12 * minute,
  from: 'Jonas Weber <jonas@weberbikes.example>',
  subject: 'Bulk order for our shop',
  text: 'Hello,\n\nWe run a small bike shop and would like 40 of your posters. Do you have a price for that many?\n\nJonas Weber',
  to: 'hello@acme.dev'
})

// What the shop app sent.
const appMail = (title: string, text: string, button: string) => ({
  html: `<div style="font-family:Helvetica,Arial,sans-serif;max-width:480px;padding:24px;color:#1f2937">
<p style="font-weight:bold;color:#1d4ed8">Acme</p><h1 style="font-size:22px">${title}</h1>
<p style="font-size:15px;line-height:24px">${text}</p>
<p><a href="https://acme.dev" style="display:inline-block;background:#1d4ed8;color:#ffffff;padding:12px 20px;border-radius:8px;text-decoration:none">${button}</a></p></div>`,
  text: `${title}\n\n${text}`
})
const orderMail = appMail(
  'Thanks for your order',
  'We are packing it now. You get another mail when it ships.',
  'See your order'
)
const resetMail = appMail(
  'Reset your password',
  'Use the button to choose a new password. The link works for one hour.',
  'Choose a password'
)
const messages = [
  { ago: 30 * hour, mail: resetMail, subject: 'Reset your password', templateName: 'reset-password', to: 'tom@okafor.example' },
  { ago: 28 * hour, mail: orderMail, subject: 'Your order 1181', templateName: 'order-confirmation', to: 'ines@costa.example' },
  { ago: 25 * hour, failure: 'the recipient address was refused', mail: orderMail, subject: 'Your order 1182', templateName: 'order-confirmation', to: 'sam@typo.example' },
  { ago: 6 * hour, mail: orderMail, subject: 'Your order 1183', templateName: 'order-confirmation', to: 'maya@fernstudio.example' },
  { ago: 50 * minute, mail: resetMail, subject: 'Reset your password', templateName: 'reset-password', to: 'elena@rossi.example' }
]

for (const message of messages) {
  await world.failWith(message.failure ?? null)
  await ago(message.ago, () =>
    call(shop, 'POST', '/api/transactional/messages', {
      ...message.mail,
      from: 'no-reply@acme.dev',
      idempotencyKey: `demo-${message.ago}`,
      subject: message.subject,
      templateName: message.templateName,
      to: message.to
    })
  )
}

await world.failWith(null)

// People who are getting the onboarding series.
const enrolled = [
  { ago: 9 * day, to: 'tom@okafor.example' },
  { ago: 4 * day, to: 'ines@costa.example' },
  { ago: 6 * hour, to: 'maya@fernstudio.example' }
]

for (const person of enrolled) {
  await ago(person.ago, () =>
    call(shop, 'POST', '/api/series/enrollments', {
      key: `onboarding-${person.to}`,
      series: 'onboarding',
      steps: [
        { after: '0 minutes', subject: 'Welcome to Acme', ...appMail('Welcome', 'Good to have you here.', 'Look around') },
        { after: '3 days', subject: 'Three tips to get started', ...appMail('Three tips', 'Small things that help in the first week.', 'Read the tips') },
        { after: '7 days', subject: 'How is it going?', ...appMail('How is it going?', 'Reply to this mail, a person reads it.', 'Open Acme') }
      ],
      to: person.to
    })
  )
}

for (const milliseconds of [9 * day, 6 * day, 4 * day, 2 * day, day, 6 * hour, 0]) {
  await ago(milliseconds, () =>
    world.run(sendDueSteps({ hostname: 'mail.acme.dev', pauseBetweenSends: 0 }))
  )
}

// Drawn here, so the demo asks no website for its icon.
const icon = (letter: string, colour: string) => ({
  body: new TextEncoder().encode(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="${colour}"/><text x="16" y="22" font-family="Helvetica,Arial,sans-serif" font-size="18" font-weight="700" fill="#fff" text-anchor="middle">${letter}</text></svg>`
  ),
  contentType: 'image/svg+xml'
})

const services = Layer.merge(
  Layer.succeedContext(
    Context.add(world.context, FindSiteIcon, async (domain) =>
      domain === 'acme.dev' ? icon('A', '#1d4ed8') : icon('B', '#15803d')
    )
  ),
  IdentityFixed(chris)
)
const { handler } = makeWebHandler(services)

const server = Bun.serve({ fetch: (request) => handler(request), hostname: 'localhost', port: 8787 })

console.log(`The demo API runs at ${server.url.href}. Start the web app with: bun run --cwd apps/web dev`)
