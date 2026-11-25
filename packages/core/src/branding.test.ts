import { describe, expect, test } from 'bun:test'

import {
  accentColorProblem,
  accentForeground,
  accentPalette,
  accentSoftShare,
  contrastRatio,
  hexToOklch,
  minimumTextContrast,
  mixOklch,
  oklchToHex,
  oklchToRgb,
  parseHexColor,
  themeSurfaces
} from './branding'

describe('parseHexColor', () => {
  test('reads #rgb and #rrggbb in either case, and nothing else', () => {
    expect(
      ['#2563eb', '#FFF', '#0a0B0c', 'red', '#12345', '2563eb', '#gggggg'].map(parseHexColor)
    ).toEqual([
      { blue: 235, green: 99, red: 37 },
      { blue: 255, green: 255, red: 255 },
      { blue: 12, green: 11, red: 10 },
      undefined,
      undefined,
      undefined,
      undefined
    ])
  })
})

describe('contrastRatio', () => {
  test('is 21 for black on white and 1 for a colour on itself', () => {
    const white = { blue: 255, green: 255, red: 255 }
    const black = { blue: 0, green: 0, red: 0 }

    expect([contrastRatio(black, white), contrastRatio(white, white)]).toEqual([21, 1])
  })
})

describe('oklchToRgb', () => {
  // oklch(62.8% 0.2577 29.23) is how CSS Color 4 writes #ff0000.
  test('turns oklch into sRGB', () => {
    expect([oklchToRgb(1, 0, 0), oklchToRgb(0, 0, 0), oklchToRgb(0.628, 0.2577, 29.23)]).toEqual([
      { blue: 255, green: 255, red: 255 },
      { blue: 0, green: 0, red: 0 },
      { blue: 0, green: 0, red: 255 }
    ])
  })
})

describe('accentColorProblem', () => {
  test('accepts a colour readable on the light and the dark surfaces', () => {
    expect(['#2563eb', '#3b82f6', '#7c3aed', '#0f766e'].map(accentColorProblem)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined
    ])
  })

  test('names the theme a colour is hard to read on', () => {
    expect(['#fff', '#fde047', '#000', '#1e1b4b', 'red'].map(accentColorProblem)).toEqual([
      'light',
      'light',
      'dark',
      'dark',
      'notAColour'
    ])
  })

  test('checks against the backgrounds and surfaces of both themes', () => {
    expect(Object.keys(themeSurfaces)).toEqual(['dark', 'light'])
  })
})

describe('accentPalette', () => {
  // Every accent the config accepts, on a grid of 16 steps per channel.
  const steps = Array.from({ length: 16 }, (_, index) => (index * 17).toString(16).padStart(2, '0'))
  const accepted = steps.flatMap((red) =>
    steps.flatMap((green) =>
      steps
        .map((blue) => `#${red}${green}${blue}`)
        .filter((colour) => accentColorProblem(colour) === undefined)
    )
  )
  const rgb = (hex: string) => parseHexColor(hex) ?? { blue: 0, green: 0, red: 0 }

  test('accent text reads at 4.5:1 on the soft tint and the backgrounds of each theme', () => {
    const lowest = Math.min(
      ...accepted.flatMap((accent) => {
        const palette = accentPalette(accent)

        return (['dark', 'light'] as const).flatMap((theme) =>
          [
            rgb(palette[theme].soft),
            ...themeSurfaces[theme].map(([lightness, chroma, hue]) =>
              oklchToRgb(lightness, chroma, hue)
            )
          ].map((background) => contrastRatio(rgb(palette[theme].text), background))
        )
      })
    )

    expect({ accepted: accepted.length > 100, readable: lowest >= minimumTextContrast }).toEqual({
      accepted: true,
      readable: true
    })
  })

  test('keeps an accent that already reads well, and lightens a dark one for the dark theme', () => {
    const blue = accentPalette('#1E40AF')
    const teal = accentPalette('#0f766e')

    expect({
      blueLight: blue.light.text,
      tealDarkIsLighter:
        contrastRatio(rgb(teal.dark.text), { blue: 0, green: 0, red: 0 }) >
        contrastRatio(rgb('#0f766e'), { blue: 0, green: 0, red: 0 })
    }).toEqual({ blueLight: '#1e40af', tealDarkIsLighter: true })
  })

  test('the soft tint is 18% of the accent mixed into the background, in oklch, in the accent hue', () => {
    const accent = hexToOklch('#b45309')
    const [lightness, chroma] = themeSurfaces.light[0]

    expect(accentPalette('#b45309').light.soft).toEqual(
      oklchToHex(mixOklch(accent, [lightness, chroma, accent[2]], accentSoftShare))
    )
  })
})

describe('accentForeground', () => {
  test('is white on a dark accent and near-black on a light one', () => {
    expect(['#2563eb', '#fde047', '#0f766e', '#93c5fd'].map(accentForeground)).toEqual([
      '#ffffff',
      '#0b0f19',
      '#ffffff',
      '#0b0f19'
    ])
  })
})
