import { resolve } from 'node:path'

import { themeSurfaces } from '@couriercrow/core/mail-rules'
import { describe, expect, it } from 'bun:test'

// The config refuses an accent colour that is hard to read on these
// backgrounds, so they must be the ones the web app paints.
describe('theme colours', () => {
  it('the backgrounds the accent is checked against are those of styles.css', async () => {
    const css = await Bun.file(resolve(import.meta.dir, '..', 'styles.css')).text()
    const dark = css.slice(css.indexOf('@media (prefers-color-scheme: dark)'))
    const light = css.slice(0, css.indexOf('@media (prefers-color-scheme: dark)'))
    const read = (block: string, name: string) => {
      const match = new RegExp(`--${name}: oklch\\(([\\d.]+) ([\\d.]+) ([\\d.]+)\\)`).exec(block)

      return match === null ? undefined : match.slice(1).map(Number)
    }

    expect({
      dark: [read(dark, 'background'), read(dark, 'surface')],
      light: [read(light, 'background'), read(light, 'surface')]
    }).toEqual({
      dark: themeSurfaces.dark.map((colour) => [...colour]),
      light: themeSurfaces.light.map((colour) => [...colour])
    })
  })
})
