import { resolve } from 'node:path'

import {
  contrastRatio,
  minimumTextContrast,
  oklchToRgb,
  parseHexColor,
  themeSurfaces
} from '@couriercrow/core/mail-rules'
import type { RgbColor } from '@couriercrow/core/mail-rules'
import { renderHook } from '@testing-library/react'
import { describe, expect, it } from 'bun:test'

import { useAccentColor } from './use-branding'

const css = await Bun.file(resolve(import.meta.dir, '..', 'styles.css')).text()
const blocks = {
  dark: css.slice(css.indexOf('@media (prefers-color-scheme: dark)'), css.indexOf('@theme')),
  light: css.slice(0, css.indexOf('@media (prefers-color-scheme: dark)'))
}

// An oklch() value of styles.css, also as the fallback of a var().
function read(block: string, name: string): number[] | undefined {
  const match = new RegExp(
    `--${name}: (?:var\\(--[\\w-]+, )?oklch\\(([\\d.]+) ([\\d.]+) ([\\d.]+)\\)`
  ).exec(block)

  return match === null ? undefined : match.slice(1).map(Number)
}

function rgbOf(oklch: number[] | undefined): RgbColor {
  const [lightness = 0, chroma = 0, hue = 0] = oklch ?? []

  return oklchToRgb(lightness, chroma, hue)
}

function surfaces(theme: keyof typeof themeSurfaces): RgbColor[] {
  return themeSurfaces[theme].map(([lightness, chroma, hue]) => oklchToRgb(lightness, chroma, hue))
}

// The lowest contrast of accent text on the soft tint and the backgrounds.
function lowest(text: RgbColor, soft: RgbColor, theme: keyof typeof themeSurfaces): number {
  return Math.min(...[soft, ...surfaces(theme)].map((background) => contrastRatio(text, background)))
}

// The config refuses an accent colour that is hard to read on these
// backgrounds, so they must be the ones the web app paints.
describe('theme colours', () => {
  it('accent text reads at 4.5:1 on the soft tint and the backgrounds with the default accent', () => {
    const themes = ['dark', 'light'] as const

    // Without app.branding, accent text is the accent itself.
    expect(
      themes.map((theme) =>
        new RegExp(`--accent-text: var\\(--accent-text-${theme}, var\\(--accent\\)\\)`).test(
          blocks[theme]
        )
      )
    ).toEqual([true, true])
    expect(
      themes.map(
        (theme) =>
          lowest(rgbOf(read(blocks[theme], 'accent')), rgbOf(read(blocks[theme], 'accent-soft')), theme) >=
          minimumTextContrast
      )
    ).toEqual([true, true])
  })

  it('accent text reads at 4.5:1 with a custom accent, from the values the app sets', () => {
    // Teal passes the config's 3:1 on both themes but is dark on the dark one.
    const { unmount } = renderHook(() => {
      useAccentColor('#0f766e')
    })
    const style = document.documentElement.style
    const value = (name: string) => parseHexColor(style.getPropertyValue(name)) ?? { blue: 0, green: 0, red: 0 }

    expect(
      (['dark', 'light'] as const).map(
        (theme) =>
          lowest(value(`--accent-text-${theme}`), value(`--accent-soft-${theme}`), theme) >=
          minimumTextContrast
      )
    ).toEqual([true, true])

    unmount()
  })

  it('the backgrounds the accent is checked against are those of styles.css', () => {
    const { dark, light } = blocks

    expect({
      dark: [read(dark, 'background'), read(dark, 'surface')],
      light: [read(light, 'background'), read(light, 'surface')]
    }).toEqual({
      dark: themeSurfaces.dark.map((colour) => [...colour]),
      light: themeSurfaces.light.map((colour) => [...colour])
    })
  })
})
