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

// The oklch() value a colour of styles.css has in a theme: one value for both,
// or the light and the dark one of light-dark(), also as fallback of a var().
function read(name: string, theme: keyof typeof themeSurfaces): number[] | undefined {
  const value = new RegExp(`--${name}: ([^;]+);`).exec(css)?.[1] ?? ''
  const colours = [...value.matchAll(/oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)/g)].map((match) =>
    match.slice(1).map(Number)
  )

  return theme === 'light' ? colours[0] : colours.at(-1)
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

    expect(
      themes.map(
        (theme) =>
          lowest(rgbOf(read('accent-text', theme)), rgbOf(read('accent-soft', theme)), theme) >=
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
    expect({
      dark: [read('background', 'dark'), read('surface', 'dark')],
      light: [read('background', 'light'), read('surface', 'light')]
    }).toEqual({
      dark: themeSurfaces.dark.map((colour) => [...colour]),
      light: themeSurfaces.light.map((colour) => [...colour])
    })
  })
})
