import { expect, test } from 'bun:test'

import { parseMail } from './parse-mail'

const host = 'mx.cloudflare.net'

function mail(...lines: string[]): Uint8Array {
  return new TextEncoder().encode(`${lines.join('\r\n')}\r\n`)
}

const empty = {
  attachments: [],
  authentication: null,
  automatic: null,
  cc: [],
  from: { address: 'a@example.com', name: null },
  html: null,
  inReplyTo: null,
  messageId: null,
  references: [],
  replyTo: [],
  subject: null,
  text: 'Body\n',
  to: ['b@example.com']
}

test('an out-of-office reply is an automatic reply', async () => {
  const raw = await Bun.file(new URL('./fixtures/out-of-office.eml', import.meta.url)).bytes()

  expect((await parseMail(raw, null)).automatic).toEqual('reply')
})

test('Auto-Submitted other than no and Precedence auto_reply make an automatic reply; Precedence bulk, junk or list alone make list mail', async () => {
  const automatic = (...headers: string[]) =>
    parseMail(
      mail('From: a@example.com', 'To: b@example.com', ...headers, '', 'Body'),
      null
    ).then((parsed) => parsed.automatic)

  expect(
    await Promise.all([
      automatic(),
      automatic('Auto-Submitted: no'),
      automatic('Auto-Submitted: No (a person wrote this)'),
      automatic('Auto-Submitted: auto-generated'),
      automatic('Auto-Submitted: auto-replied; owner-email="a@example.com"'),
      automatic('Precedence: bulk'),
      automatic('Precedence: Junk'),
      automatic('Precedence: list'),
      automatic('Precedence: auto_reply'),
      automatic('Precedence: first-class'),
      automatic('Precedence: list', 'Auto-Submitted: auto-replied'),
      automatic('Precedence: list', 'Auto-Submitted: no')
    ])
  ).toEqual([
    null,
    null,
    null,
    'reply',
    'reply',
    'list',
    'list',
    'list',
    'reply',
    null,
    'reply',
    'list'
  ])
})

test('reads the Reply-To addresses, groups included', async () => {
  const parsed = await parseMail(
    mail(
      'From: noreply@forms.example',
      'To: b@example.com',
      'Reply-To: Customer <customer@example.com>, Team: x@example.com, y@example.com;',
      '',
      'Body'
    ),
    null
  )

  expect(parsed).toEqual({
    ...empty,
    from: { address: 'noreply@forms.example', name: null },
    replyTo: ['customer@example.com', 'x@example.com', 'y@example.com']
  })
})

test('unfolds a folded header', async () => {
  const parsed = await parseMail(
    mail(
      'From: a@example.com',
      'To: b@example.com',
      'Subject: A long subject',
      ' that continues here',
      '',
      'Body'
    ),
    null
  )

  expect(parsed).toEqual({
    ...empty,
    subject: 'A long subject that continues here'
  })
})

test('decodes an encoded-word subject and sender name', async () => {
  const parsed = await parseMail(
    mail(
      'From: =?UTF-8?B?SsO8cmdlbg==?= <a@example.com>',
      'To: b@example.com',
      'Subject: =?UTF-8?Q?Gr=C3=BC=C3=9Fe?=',
      '',
      'Body'
    ),
    null
  )

  expect(parsed).toEqual({
    ...empty,
    from: { address: 'a@example.com', name: 'Jürgen' },
    subject: 'Grüße'
  })
})

test('stores ids with angle brackets, adding them when missing', async () => {
  const parsed = await parseMail(
    mail(
      'From: a@example.com',
      'To: b@example.com',
      'Message-ID: plain@example.com',
      'In-Reply-To: parent@example.com',
      'References: <root@example.com> middle@example.com',
      '',
      'Body'
    ),
    null
  )

  expect(parsed).toEqual({
    ...empty,
    inReplyTo: '<parent@example.com>',
    messageId: '<plain@example.com>',
    references: ['<root@example.com>', '<middle@example.com>']
  })
})

test('drops empty tokens in References', async () => {
  const parsed = await parseMail(
    mail(
      'From: a@example.com',
      'To: b@example.com',
      'References:   <one@example.com>   ',
      ' <two@example.com>',
      '',
      'Body'
    ),
    null
  )

  expect(parsed).toEqual({
    ...empty,
    references: ['<one@example.com>', '<two@example.com>']
  })
})

test('a missing From gives null', async () => {
  const parsed = await parseMail(
    mail('To: b@example.com', '', 'Body'),
    null
  )

  expect(parsed).toEqual({ ...empty, from: null })
})

test('uses the first address when From has two', async () => {
  const parsed = await parseMail(
    mail(
      'From: First <a@example.com>, Second <c@example.com>',
      'To: b@example.com',
      '',
      'Body'
    ),
    null
  )

  expect(parsed).toEqual({
    ...empty,
    from: { address: 'a@example.com', name: 'First' }
  })
})

test('cuts a long attachment filename and keeps the extension', async () => {
  const filename = `${'a'.repeat(300)}.pdf`
  const parsed = await parseMail(
    mail(
      'From: a@example.com',
      'To: b@example.com',
      'Content-Type: multipart/mixed; boundary="x"',
      '',
      '--x',
      'Content-Type: text/plain',
      '',
      'Body',
      '--x',
      'Content-Type: application/pdf',
      `Content-Disposition: attachment; filename="${filename}"`,
      'Content-Transfer-Encoding: base64',
      '',
      'SGVsbG8=',
      '--x--'
    ),
    null
  )

  expect(parsed.attachments.map((attachment) => attachment.filename)).toEqual([
    `${'a'.repeat(251)}.pdf`
  ])
})

test('takes the first id of an In-Reply-To that names several', async () => {
  const parsed = await parseMail(
    mail(
      'From: a@example.com',
      'To: b@example.com',
      'In-Reply-To: <first@example.com> (Sam) <second@example.com>',
      '',
      'Body'
    ),
    null
  )

  expect(parsed).toEqual({ ...empty, inReplyTo: '<first@example.com>' })
})

test('treats a Message-ID or In-Reply-To over 998 characters as absent', async () => {
  const long = `<${'a'.repeat(1000)}@example.com>`
  const parsed = await parseMail(
    mail(
      'From: a@example.com',
      'To: b@example.com',
      `Message-ID: ${long}`,
      `In-Reply-To: ${long}`,
      '',
      'Body'
    ),
    null
  )

  expect(parsed).toEqual(empty)
})

const verdict = 'spf=pass; dkim=pass; dmarc=pass'

test('a forged Authentication-Results header alone gives null', async () => {
  const parsed = await parseMail(
    mail(
      'Authentication-Results: evil.example; spf=pass; dkim=pass; dmarc=pass',
      'From: a@example.com',
      'To: b@example.com',
      '',
      'Body'
    ),
    host
  )

  expect(parsed.authentication).toEqual(null)
})

test('the trusted header gives the verdict', async () => {
  const parsed = await parseMail(
    mail(
      `Authentication-Results: MX.Cloudflare.net; ${verdict}`,
      'Authentication-Results: evil.example; spf=fail; dkim=fail; dmarc=fail',
      'From: a@example.com',
      'To: b@example.com',
      '',
      'Body'
    ),
    host
  )

  expect(parsed.authentication).toEqual({
    dkim: 'pass',
    dmarc: 'pass',
    spf: 'pass'
  })
})

test('a forged header above the trusted one is ignored', async () => {
  const parsed = await parseMail(
    mail(
      'Authentication-Results: evil.example; spf=pass; dkim=pass; dmarc=pass',
      'Authentication-Results: mx.cloudflare.net; spf=fail; dkim=none; dmarc=fail',
      'From: a@example.com',
      'To: b@example.com',
      '',
      'Body'
    ),
    host
  )

  expect(parsed.authentication).toEqual({
    dkim: 'none',
    dmarc: 'fail',
    spf: 'fail'
  })
})

test('no trusted host gives null', async () => {
  const parsed = await parseMail(
    mail(
      `Authentication-Results: mx.cloudflare.net; ${verdict}`,
      'From: a@example.com',
      'To: b@example.com',
      '',
      'Body'
    ),
    null
  )

  expect(parsed.authentication).toEqual(null)
})
