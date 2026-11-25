import { resolve } from 'node:path'

import { expect, test } from 'bun:test'

import { findOldNames } from './old-product-name'

const root = resolve(import.meta.dir, '..')

// These files name the old product on purpose: the rules themselves, and the
// slice 1 plan, a dated record of how that slice was built, with its commit
// messages, which is not changed afterwards.
const skipped = new Set([
  'docs/superpowers/plans/2026-11-23-mailboxes-slice-1.md',
  'scripts/old-product-name.test.ts',
  'scripts/old-product-name.ts'
])

function trackedFiles(): ReadonlyArray<string> {
  const listed = Bun.spawnSync(
    ['git', 'ls-files', '--cached', '--others', '--exclude-standard'],
    { cwd: root }
  )

  return listed.stdout
    .toString()
    .split('\n')
    .filter((file) => file !== '')
    .filter((file) => !file.startsWith('.impeccable/'))
    .filter((file) => !skipped.has(file))
    .filter((file) => !/\.(?:png|jpg|jpeg|gif|ico|woff2?)$/.test(file))
}

test('the old product name appears nowhere in the repository', async () => {
  const findings = []

  for (const file of trackedFiles()) {
    const path = resolve(root, file)

    if (!(await Bun.file(path).exists())) {
      continue
    }

    findings.push(...findOldNames(file, await Bun.file(path).text()))
  }

  expect(findings).toEqual([])
})

test('finds each way the old product was named', () => {
  const lines = [
    "import { defineMail } from '@mailbox/core'",
    'Run mailbox deploy first.',
    'bunx mailbox plan',
    'MAILBOX_URL=https://mail.acme.dev',
    'Delete .mailbox/credentials.json',
    "export const workerName = 'mailbox'",
    "export const peoplePolicyName = 'Mailbox people'",
    'Could not reach Mailbox at https://mail.acme.dev.',
    '    <title>Mailbox</title>',
    "expect(document.title).toEqual('(3) Mailbox')",
    '+ deploy mailbox app to mail.acme.dev',
    'This is a bug in mailbox; please report it.',
    "'dist\\n.mailbox\\n'",
    "expect(calls).toEqual(['workerExists mailbox'])",
    "'  + create database mailbox',",
    'Set CLOUDFLARE_API_TOKEN before running mailbox.',
    "const workerName = 'mailbox' // behind a feature flag"
  ]

  expect(
    findOldNames('sample.ts', lines.join('\n')).map((finding) => [finding.line, finding.rule])
  ).toEqual([
    [1, 'old package name'],
    [2, 'old command'],
    [3, 'old command'],
    [4, 'old environment variable'],
    [5, 'old local folder'],
    [6, 'old resource name'],
    [7, 'old product name'],
    [8, 'old product name'],
    [9, 'old product name'],
    [10, 'old product name'],
    [11, 'old product name'],
    [12, 'old product name'],
    [13, 'old local folder'],
    [14, 'old resource name'],
    [15, 'old resource name'],
    [16, 'old product name'],
    [17, 'old resource name']
  ])
})

test('leaves the domain word alone', () => {
  const lines = [
    'A mailbox you remove from the config is archived.',
    "Mailbox hello@acme.dev lists \"sam\", but there is no person named \"sam\" under people.",
    'Mailbox name "x" on acme.dev is not valid.',
    "wroteFirst: Schema.Literals(['contact', 'mailbox'])",
    'SELECT * FROM mailbox_access WHERE mailbox_address = ?',
    "import type { Mailbox, MailboxAccess } from './types'",
    'GET /api/mailboxes/hello@acme.dev/threads',
    'const mailbox = options.mailbox',
    'the shared mailbox and its people',
    "reason: 'Mailbox is full'",
    "'  + add mailbox hello@acme.dev'",
    "'  ~ restore mailbox billing@acme.dev'",
    "export const initFlagNames = ['domain', 'email', 'hostname', 'mailbox', 'name'] as const",
    "    flag: 'mailbox',"
  ]

  expect(findOldNames('sample.ts', lines.join('\n'))).toEqual([])
})
