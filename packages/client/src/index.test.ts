import { resolve } from 'node:path'

import { expect, test } from 'bun:test'

// The base entry must bundle in an app that has neither React nor React
// Email: no import of them, static or dynamic, may be reachable from it.
test('the base entry bundles without React or React Email', async () => {
  const imported: string[] = []
  const result = await Bun.build({
    entrypoints: [resolve(import.meta.dir, 'index.ts')],
    plugins: [
      {
        name: 'no-react',
        setup(build) {
          build.onResolve({ filter: /^(?:@react-email\/|react(?:-dom)?(?:\/|$))/ }, (args) => {
            imported.push(args.path)

            return { external: true, path: args.path }
          })
        }
      }
    ],
    target: 'browser'
  })

  expect({ imported, success: result.success }).toEqual({ imported: [], success: true })
})
