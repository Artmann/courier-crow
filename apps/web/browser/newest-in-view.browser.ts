import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { expect, type Page, test } from '@playwright/test'

// Built by the test:browser script before Playwright starts.
const bundle = readFileSync(
  join(import.meta.dirname, '.build', 'newest-in-view.js'),
  'utf8'
)

test.beforeEach(async ({ page }) => {
  await page.setContent('<!doctype html><html><body></body></html>')
  await page.addScriptTag({ content: bundle })
})

async function render(page: Page, heights: number[]) {
  await page.evaluate((all) => {
    ;(window as unknown as { renderThread: (heights: number[]) => void }).renderThread(all)
  }, heights)
  await page.waitForSelector('[data-message]')
}

// Where the newest message starts, from the top of the 500px that show.
function newestTop(page: Page): Promise<number> {
  return page.evaluate(() => {
    const newest = [...document.querySelectorAll('[data-message]')].at(-1)
    const scroller = newest?.parentElement?.parentElement?.parentElement

    return (newest?.getBoundingClientRect().top ?? 0) - (scroller?.getBoundingClientRect().top ?? 0)
  })
}

function growNewest(page: Page, height: number) {
  return page.evaluate((pixels) => {
    const newest = [...document.querySelectorAll<HTMLElement>('[data-message]')].at(-1)

    newest?.style.setProperty('height', `${pixels}px`)
  }, height)
}

test('a long thread opens at its newest message, also when that gets its height later', async ({
  page
}) => {
  await render(page, [400, 400, 400, 100])
  await growNewest(page, 900)

  await expect.poll(() => newestTop(page)).toEqual(56)
})

test('a thread whose newest message is near the top stays at its top', async ({ page }) => {
  await render(page, [40, 40, 900])
  await page.waitForTimeout(100)

  expect(await newestTop(page)).toEqual(80)
})

test('the page stays where it is once the reader does something', async ({ page }) => {
  await render(page, [400, 400, 400, 900])
  await expect.poll(() => newestTop(page)).toEqual(56)

  await page.mouse.move(100, 100)
  await page.mouse.wheel(0, -300)
  await expect.poll(() => newestTop(page)).toEqual(356)
  await growNewest(page, 1200)
  await page.waitForTimeout(100)

  expect(await newestTop(page)).toEqual(356)
})
