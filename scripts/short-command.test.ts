import { resolve } from 'node:path'

import { expect, test } from 'bun:test'

import { findShortCommands } from './short-command'

const root = resolve(import.meta.dir, '..')

// These files name the pattern on purpose.
const skipped = new Set(['scripts/short-command.test.ts', 'scripts/short-command.ts'])

function trackedFiles(): ReadonlyArray<string> {
  const listed = Bun.spawnSync(
    ['git', 'ls-files', '--cached', '--others', '--exclude-standard'],
    { cwd: root }
  )

  return listed.stdout
    .toString()
    .split('\n')
    .filter((file) => file !== '')
    .filter((file) => !file.startsWith('.impeccable/') && !file.startsWith('.superpowers/'))
    .filter((file) => !skipped.has(file))
    .filter((file) => !/\.(?:png|jpg|jpeg|gif|ico|woff2?)$/.test(file))
}

test('no message, doc or example tells a person to type bunx crow', async () => {
  const findings = []

  for (const file of trackedFiles()) {
    const path = resolve(root, file)

    if (!(await Bun.file(path).exists())) {
      continue
    }

    findings.push(...findShortCommands(file, await Bun.file(path).text()))
  }

  expect(findings).toEqual([])
})

test('finds bunx crow followed by a space, and nothing else', () => {
  const lines = [
    '  bunx crow doctor',
    'Run `bunx crow plan` first.',
    'bunx couriercrow deploy',
    'the crow command',
    'bunx crow'
  ]

  expect(findShortCommands('sample.md', lines.join('\n'))).toEqual([
    { file: 'sample.md', line: 1, text: 'bunx crow doctor' },
    { file: 'sample.md', line: 2, text: 'Run `bunx crow plan` first.' }
  ])
})
