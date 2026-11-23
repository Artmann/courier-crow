import { afterEach } from 'bun:test'
import { cleanup } from '@testing-library/react'
import createDOMPurify from 'dompurify'
import { JSDOM } from 'jsdom'

import { setPurifier } from './src/threads/prepare-mail-html'

setPurifier(createDOMPurify(new JSDOM('').window as never))

afterEach(() => {
  cleanup()
})
