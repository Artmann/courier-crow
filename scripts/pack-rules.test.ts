import { expect, test } from 'bun:test'

import { maxTarballBytes, packProblems } from './pack-rules'

test('a tarball with only shipped files passes', () => {
  expect(
    packProblems('couriercrow-0.1.0.tgz', 600_000, [
      'package/package.json',
      'package/bin/crow.js',
      'package/src/bin.ts',
      'package/bundle/worker/worker.js',
      'package/bundle/web/index.html'
    ])
  ).toEqual([])
})

test('names every file that must not ship, and a tarball that is too large', () => {
  expect(
    packProblems('couriercrow-0.1.0.tgz', maxTarballBytes + 1, [
      'package/bundle/worker/worker.js.map',
      'package/src/bin.test.ts',
      'package/src/enroll.test.tsx',
      'package/src/deploy-world.ts',
      'package/.env',
      'package/.env.local',
      'package/.courier-crow/credentials.json',
      'package/examples/.courier-crow/build/wrangler.json',
      'package/src/bin.ts'
    ])
  ).toEqual([
    'couriercrow-0.1.0.tgz contains a source map: bundle/worker/worker.js.map',
    'couriercrow-0.1.0.tgz contains a test file: src/bin.test.ts',
    'couriercrow-0.1.0.tgz contains a test file: src/enroll.test.tsx',
    'couriercrow-0.1.0.tgz contains a test file: src/deploy-world.ts',
    'couriercrow-0.1.0.tgz contains a .env file: .env',
    'couriercrow-0.1.0.tgz contains a .env file: .env.local',
    'couriercrow-0.1.0.tgz contains a file from .courier-crow/: .courier-crow/credentials.json',
    'couriercrow-0.1.0.tgz contains a file from .courier-crow/: examples/.courier-crow/build/wrangler.json',
    'couriercrow-0.1.0.tgz is 5.0 MB. The limit is 5 MB.'
  ])
})
