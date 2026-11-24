import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { expect, test } from '@playwright/test'

// The placeholder highlights in a real Chromium: a textarea with a
// scrollbar and the backdrop under it, styled the way PlaceholderTextarea
// styles them. After alignBackdrop the backdrop's text has exactly the
// textarea's width, so it wraps into the same lines, and it scrolls with it.

// Built by the test:browser script before Playwright starts.
const bundle = readFileSync(join(import.meta.dirname, '.build', 'backdrop.js'), 'utf8')

// Playwright starts headless Chromium with --hide-scrollbars; this test needs
// them.
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } })

const shared =
  'box-sizing: border-box; font: 14px/20px sans-serif; padding: 8px 12px; white-space: pre-wrap; overflow-wrap: break-word; margin: 0;'

test.beforeEach(async ({ page }) => {
  // A scrollbar that takes room, as on Windows, Linux and a Mac set to
  // always show scrollbars. Headless Chromium on a Mac draws overlay
  // scrollbars that take none.
  await page.setContent(`<!doctype html>
    <html><head><style>
      #textarea::-webkit-scrollbar { width: 15px; }
      #textarea::-webkit-scrollbar-thumb { background: #999; }
    </style></head><body>
      <div style="position: relative; width: 260px;">
        <div id="backdrop" style="${shared} position: absolute; inset: 0; overflow: hidden; border: 1px solid transparent; color: transparent;"></div>
        <textarea id="textarea" style="${shared} position: relative; display: block; width: 260px; height: 100px; border: 1px solid #999; overflow: auto; resize: both; background: transparent;"></textarea>
      </div>
    </body></html>`)
  await page.addScriptTag({ content: bundle })
})

test('the backdrop wraps like the textarea next to its scrollbar and follows its scrolling', async ({
  page
}) => {
  const result = await page.evaluate(() => {
    const align = (window as unknown as {
      alignBackdrop: (textarea: HTMLTextAreaElement, backdrop: HTMLElement) => void
    }).alignBackdrop
    const textarea = document.getElementById('textarea') as HTMLTextAreaElement
    const backdrop = document.getElementById('backdrop') as HTMLElement
    const text = Array.from(
      { length: 12 },
      (_, index) => `Line ${index} says hello to {{firstName}} at {{company}} and goes on a while.`
    ).join(' ')

    textarea.value = text
    // As the component does: one more line break, so a trailing one counts.
    backdrop.textContent = `${text}\n`

    const contentWidth = (element: HTMLElement) => {
      const style = getComputedStyle(element)

      return (
        element.clientWidth -
        Number.parseFloat(style.paddingLeft) -
        Number.parseFloat(style.paddingRight)
      )
    }
    const before = {
      backdrop: contentWidth(backdrop),
      textarea: contentWidth(textarea)
    }

    align(textarea, backdrop)
    textarea.scrollTop = 120
    align(textarea, backdrop)

    return {
      after: { backdrop: contentWidth(backdrop), textarea: contentWidth(textarea) },
      before,
      heights: { backdrop: backdrop.scrollHeight, textarea: textarea.scrollHeight },
      scrollbar: textarea.offsetWidth - textarea.clientWidth - 2,
      scrollTops: { backdrop: backdrop.scrollTop, textarea: textarea.scrollTop }
    }
  })

  // The textarea shows a scrollbar, so without alignment the widths differ.
  expect(result.scrollbar).toBeGreaterThan(0)
  expect(result.before.backdrop).toBeGreaterThan(result.before.textarea)
  expect(result.after.backdrop).toEqual(result.after.textarea)
  expect(result.heights.backdrop).toEqual(result.heights.textarea)
  expect(result.scrollTops.textarea).toBeGreaterThan(0)
  expect(result.scrollTops.backdrop).toEqual(result.scrollTops.textarea)
})
