// The last step of prepack: the package must not be packed without the app
// it deploys. The bundle script ran just before.
import { relative, resolve } from 'node:path'

import { missingBundleParts } from '../src/build-config'

const packageDirectory = resolve(import.meta.dir, '..')
const missing = await missingBundleParts(resolve(packageDirectory, 'bundle'))

if (missing.length > 0) {
  console.error(
    `The app bundle is incomplete, so nothing was packed. Missing: ${missing
      .map((path) => relative(packageDirectory, path))
      .join(', ')}. Run bun run build at the repository root and pack again.`
  )
  process.exit(1)
}
