import { expect, test } from 'bun:test'

import { packageName } from './index'

test('exports the package name', () => {
  expect(packageName).toEqual('core')
})
