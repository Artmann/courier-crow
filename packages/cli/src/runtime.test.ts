import { resolve } from 'node:path'

import { expect, test } from 'bun:test'

import { bunVersionProblem, minimumBunVersion, nodeMessage } from './runtime'

test('accepts the minimum Bun version and anything newer', () => {
  expect(
    [minimumBunVersion, '1.4.1', '1.5.0', '2.0.0', '1.4.0-canary.1'].map(bunVersionProblem)
  ).toEqual([undefined, undefined, undefined, undefined, undefined])
})

test('says how to upgrade an older Bun', () => {
  expect(['1.3.9', '0.9.0'].map(bunVersionProblem)).toEqual([
    'Courier Crow needs Bun 1.4.0 or newer. You have 1.3.9. Run bun upgrade.',
    'Courier Crow needs Bun 1.4.0 or newer. You have 0.9.0. Run bun upgrade.'
  ])
})

test('the message for Node says where to get Bun, and bin/crow.js prints it', async () => {
  const shim = await Bun.file(resolve(import.meta.dir, '..', 'bin', 'crow.js')).text()

  expect(nodeMessage).toEqual(
    "Courier Crow's command line needs Bun. Install it from https://bun.sh, then run bunx couriercrow."
  )
  expect(shim.includes(JSON.stringify(nodeMessage))).toEqual(true)
})

test('bin/crow.js under Node prints the message and fails', () => {
  const node = Bun.which('node')

  if (node === null) {
    return
  }

  const run = Bun.spawnSync([node, resolve(import.meta.dir, '..', 'bin', 'crow.js')])

  expect({ code: run.exitCode, stderr: run.stderr.toString() }).toEqual({
    code: 1,
    stderr: `${nodeMessage}\n`
  })
})
