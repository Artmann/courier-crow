// The production mail frame, bundled for the browser test with Bun's bundler
// (see the test:browser script).
import { createRoot } from 'react-dom/client'

import { HtmlFrame } from '../src/threads/html-frame'
import { mailSandbox } from '../src/threads/prepare-mail-html'

function renderMail(html: string) {
  const container = document.createElement('div')

  document.body.append(container)
  createRoot(container).render(<HtmlFrame html={html} title="Mail" unsafe={null} />)
}

Object.assign(window, { mailSandbox, renderMail })
