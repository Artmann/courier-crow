import { createMailClient } from '@couriercrow/client/react'

import { Welcome } from './emails/welcome'

// The three values bunx couriercrow deploy printed for this app. The app
// needs series: { from, postalAddress } in mail.config.ts, and the
// deployment needs RESEND_API_KEY (bunx couriercrow set-secret
// RESEND_API_KEY).
const mail = createMailClient({
  clientId: process.env['COURIER_CROW_CLIENT_ID'],
  clientSecret: process.env['COURIER_CROW_CLIENT_SECRET'],
  url: process.env['COURIER_CROW_URL']
})

const to = process.argv[2] ?? 'kim@example.com'
// One key per person and series. Running this again with the same address
// gives the same enrolment and sends nothing new.
const key = `onboarding-${to}`

if (process.argv[3] === 'cancel') {
  const cancelled = await mail.cancelEnrollment(key)

  console.log(
    cancelled.state === 'unknown' ? cancelled.notice : `The enrolment of ${to} is ${cancelled.state}.`
  )
  process.exit(0)
}

const result = await mail.enroll({
  key,
  series: 'onboarding',
  steps: [
    {
      after: '0 minutes',
      subject: 'Welcome to Acme',
      template: <Welcome name="Kim" url="https://acme.dev/sign-in" />
    },
    {
      after: '3 days',
      html: '<p>Three tips to get started: invite your team, add a domain, send a test mail.</p>',
      subject: 'Three tips',
      text: 'Three tips to get started: invite your team, add a domain, send a test mail.'
    },
    {
      after: '7 days',
      html: '<p>How is it going? Reply to this mail and tell us.</p>',
      subject: 'How is it going?',
      text: 'How is it going? Reply to this mail and tell us.'
    }
  ],
  to
})

if (result.state === 'unknown') {
  // Courier Crow did not answer. Enrolling again with the same key is safe.
  console.error(result.notice)
  process.exit(1)
}

console.log(`${to} is ${result.state} in ${result.series}:`)

for (const step of result.steps) {
  console.log(`  ${step.position}. ${step.subject}: ${step.state}, due ${step.dueAt}`)
}
