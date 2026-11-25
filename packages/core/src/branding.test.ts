import { describe, expect, test } from 'bun:test'

import {
  accentColorProblem,
  accentForeground,
  contrastRatio,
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
