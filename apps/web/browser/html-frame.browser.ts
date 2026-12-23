import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { expect, type Page, test } from '@playwright/test'

// The frame a mail is shown in, in a real Chromium: only a browser lays the
// mail out, and only a browser holds back its scripts.

// Built by the test:browser script before Playwright starts.
const bundle = readFileSync(join(import.meta.dirname, '.build', 'html-frame.js'), 'utf8')

test.beforeEach(async ({ page }) => {
  await page.setContent(
    '<!doctype html><html><head><style>iframe{border:0;transform-origin:0 0}body{width:600px}.overflow-x-hidden{overflow:hidden}</style></head><body></body></html>'
  )
  await page.addScriptTag({ content: bundle })
})

async function render(page: Page, html: string) {
  await page.evaluate((mail) => {
    ;(window as unknown as { renderMail: (html: string) => void }).renderMail(mail)
  }, html)
}

function frameHeight(page: Page): Promise<number> {
  return page.evaluate(() => document.querySelector('iframe')?.clientHeight ?? 0)
}

test('the frame is as tall as the mail, also when the frame gets narrower', async ({ page }) => {
  await render(page, '<div style="height:1500px"></div><div style="float:left;width:400px;height:100px"></div><div style="float:left;width:150px;height:100px"></div>')

  // 12px of padding above and below.
  await expect.poll(() => frameHeight(page)).toEqual(1624)

  await page.addStyleTag({ content: 'body{width:450px}' })

  await expect.poll(() => frameHeight(page)).toEqual(1724)
})

test('a short mail gets a short frame, whatever height it asks for', async ({ page }) => {
  await render(
    page,
    '<html style="height:100%"><body style="height:100%;min-height:100vh"><div style="height:50px"></div></body></html>'
  )

  await expect.poll(() => frameHeight(page)).toEqual(74)
})

test('a mail with a part as tall as its frame does not grow without end', async ({ page }) => {
  await render(page, '<div style="height:100vh"></div>')
  await page.waitForTimeout(500)

  const height = await frameHeight(page)

  await page.waitForTimeout(500)

  expect(await frameHeight(page)).toEqual(height)
  expect(height).toBeLessThan(400)
})

test('a mail with a fixed width is shrunk to fit, and can be shown at full size', async ({
  page
}) => {
  await page.addStyleTag({ content: 'body{width:300px}' })
  await render(page, '<div style="width:588px;height:976px"></div>')

  const shown = () =>
    page.evaluate(() => {
      const { height, width } =
        document.querySelector('iframe')?.getBoundingClientRect() ?? new DOMRect()

      return { height, width }
    })

  // 588 wide after 12px of padding, and 1000 tall with it: half of that fits.
  await expect.poll(shown).toEqual({ height: 500, width: 300 })

  await page.getByRole('button', { name: 'Show full size' }).click()

  expect(await shown()).toEqual({ height: 1000, width: 600 })
})

test('a mail with a layout for phones uses it instead of shrinking', async ({ page }) => {
  await page.addStyleTag({ content: 'body{width:300px}' })
  await render(
    page,
    '<style>.card{width:588px;height:50px}@media (max-width:480px){.card{width:100%}}</style><div class="card"></div>'
  )

  await expect.poll(() => frameHeight(page)).toEqual(74)
  expect(await page.getByRole('button').count()).toEqual(0)
})

// How far the frame is moved to the left, and how much of it shows.
async function place(page: Page) {
  return page.evaluate(() => {
    const frame = document.querySelector('iframe')
    const sheet = frame?.parentElement

    return {
      frameWidth: frame?.clientWidth,
      moved: (sheet?.getBoundingClientRect().left ?? 0) - (frame?.getBoundingClientRect().left ?? 0),
      sheetWidth: sheet?.clientWidth
    }
  })
}

const card = '<table width="300" align="center" cellspacing="0" style="background:#eef"><tr><td>Total</td></tr></table>'
const whole = { frameWidth: 600, moved: 0, sheetWidth: 600 }

test('a centred mail of a fixed width starts at the left, at the same layout', async ({ page }) => {
  await render(
    page,
    `<div style="max-height:0;overflow:hidden">Preview</div><img src="data:," width="1" height="1"><table width="100%" bgcolor="#ffffff"><tr><td>${card}</td></tr></table>`
  )

  // (600 - 300) / 2, less the 12px of padding that stay.
  await expect.poll(() => place(page)).toEqual({ frameWidth: 600, moved: 138, sheetWidth: 324 })
})

for (const [name, html] of [
  ['with a coloured page', `<body style="background:#eee">${card}</body>`],
  ['on a coloured band', `<div style="background:#eee">${card}</div>`],
  ['with text at the left', `<p>Hi Sam,</p>${card}`],
  ['written from right to left', '<p dir="rtl">שלום</p>']
] as const) {
  test(`a mail ${name} keeps its full width`, async ({ page }) => {
    await render(page, html)
    await expect.poll(() => frameHeight(page)).toBeGreaterThan(0)
    await page.waitForTimeout(300)

    expect(await place(page)).toEqual(whole)
  })
}

test('the sandbox runs no script even when nothing was sanitised', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { mailSandbox } = window as unknown as { mailSandbox: string }
    const attack = "parent.document.title = 'taken'"

    async function load(sandbox: string | null) {
      const frame = document.createElement('iframe')
      const loaded = new Promise((resolve) => {
        frame.addEventListener('load', resolve, { once: true })
      })

      if (sandbox !== null) {
        frame.setAttribute('sandbox', sandbox)
      }

      document.title = 'safe'
      frame.srcdoc = `<script>${attack}</script><img src="data:," onerror="${attack}"><svg onload="${attack}"></svg>`
      document.body.append(frame)
      await loaded
      await new Promise((resolve) => {
        setTimeout(resolve, 100)
      })

      return document.title
    }

    return { sandboxed: await load(mailSandbox), unprotected: await load(null) }
  })

  // Without the sandbox the same mail does take over, so the attack is real.
  expect(result).toEqual({ sandboxed: 'safe', unprotected: 'taken' })
})
