// app.branding: the name and the accent colour of the web app. The accent is
// used on buttons, links and marks in the light and the dark theme, so it has
// to stand out against both: WCAG asks 3:1 for parts of the interface. This
// module imports nothing, so the web app can use it.

export const defaultAppName = 'Courier Crow'
export const maxBrandNameLength = 40

// The minimum contrast of the accent against every background it is on.
export const minimumAccentContrast = 3

export interface RgbColor {
  blue: number
  green: number
  red: number
}

// The backgrounds the accent sits on, as apps/web/src/styles.css defines
// them (--background and --surface of each theme), in oklch: lightness,
// chroma, hue. A web test checks that they match the file.
export const themeSurfaces = {
  dark: [
    [0.145, 0.004, 265],
    [0.178, 0.005, 265]
  ],
  light: [
    [0.976, 0.0015, 260],
    [0.998, 0.0005, 260]
  ]
} as const satisfies Record<'dark' | 'light', readonly (readonly [number, number, number])[]>

const white: RgbColor = { blue: 255, green: 255, red: 255 }
// The text on a light accent: almost black.
const darkText = '#0b0f19'

export function parseHexColor(text: string): RgbColor | undefined {
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(text)
  const long = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(text)
  const parts = short === null ? long?.slice(1) : short.slice(1).map((part) => part + part)

  if (parts === undefined) {
    return undefined
  }

  const [red, green, blue] = parts.map((part) => Number.parseInt(part, 16))

  return red === undefined || green === undefined || blue === undefined
    ? undefined
    : { blue, green, red }
}

function toByte(linear: number): number {
  const clamped = Math.min(1, Math.max(0, linear))
  const encoded = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * clamped ** (1 / 2.4) - 0.055

  return Math.round(encoded * 255)
}

// CSS oklch() to sRGB, by way of OKLab (Björn Ottosson's matrices).
export function oklchToRgb(lightness: number, chroma: number, hue: number): RgbColor {
  const radians = (hue * Math.PI) / 180
  const a = chroma * Math.cos(radians)
  const b = chroma * Math.sin(radians)
  const long = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const medium = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const short = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3

  return {
    blue: toByte(-0.0041960863 * long - 0.7034186147 * medium + 1.707614701 * short),
    green: toByte(-1.2684380046 * long + 2.6097574011 * medium - 0.3413193965 * short),
    red: toByte(4.0767416621 * long - 3.3077115913 * medium + 0.2309699292 * short)
  }
}

function relativeLuminance(color: RgbColor): number {
  const linear = (channel: number) => {
    const value = channel / 255

    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  }

  return 0.2126 * linear(color.red) + 0.7152 * linear(color.green) + 0.0722 * linear(color.blue)
}

// WCAG 2 contrast ratio, from 1 to 21.
export function contrastRatio(first: RgbColor, second: RgbColor): number {
  const [lighter, darker] = [relativeLuminance(first), relativeLuminance(second)].sort(
    (left, right) => right - left
  )

  return ((lighter ?? 0) + 0.05) / ((darker ?? 0) + 0.05)
}

function lowestContrast(color: RgbColor, theme: keyof typeof themeSurfaces): number {
  return Math.min(
    ...themeSurfaces[theme].map(([lightness, chroma, hue]) =>
      contrastRatio(color, oklchToRgb(lightness, chroma, hue))
    )
  )
}

// What is wrong with an accent colour: not a hex colour, or too little
// contrast on the light or the dark theme. Undefined when it is fine.
export function accentColorProblem(text: string): 'dark' | 'light' | 'notAColour' | undefined {
  const color = parseHexColor(text)

  if (color === undefined) {
    return 'notAColour'
  }

  if (lowestContrast(color, 'light') < minimumAccentContrast) {
    return 'light'
  }

  if (lowestContrast(color, 'dark') < minimumAccentContrast) {
    return 'dark'
  }

  return undefined
}

// WCAG asks 4.5:1 for text. Accent-coloured text (links, a selected tab or
// mailbox) sits on the soft tint and on the backgrounds.
export const minimumTextContrast = 4.5

// How much of the accent the soft tint of selected rows holds.
export const accentSoftShare = 0.18

export type Oklch = readonly [lightness: number, chroma: number, hue: number]

function toLinear(channel: number): number {
  const value = channel / 255

  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
}

// sRGB to oklch, by way of OKLab (Björn Ottosson's matrices).
export function rgbToOklch(color: RgbColor): Oklch {
  const red = toLinear(color.red)
  const green = toLinear(color.green)
  const blue = toLinear(color.blue)
  const long = Math.cbrt(0.4122214708 * red + 0.5363325363 * green + 0.0514459929 * blue)
  const medium = Math.cbrt(0.2119034982 * red + 0.6806995451 * green + 0.1073969566 * blue)
  const short = Math.cbrt(0.0883024619 * red + 0.2817188376 * green + 0.6299787005 * blue)
  const lightness = 0.2104542553 * long + 0.793617785 * medium - 0.0040720468 * short
  const a = 1.9779984951 * long - 2.428592205 * medium + 0.4505937099 * short
  const b = 0.0259040371 * long + 0.7827717662 * medium - 0.808675766 * short
  const hue = (Math.atan2(b, a) * 180) / Math.PI

  return [lightness, Math.hypot(a, b), hue < 0 ? hue + 360 : hue]
}

export function hexToOklch(text: string): Oklch {
  return rgbToOklch(parseHexColor(text) ?? white)
}

export function rgbToHex(color: RgbColor): string {
  return `#${[color.red, color.green, color.blue]
    .map((channel) => channel.toString(16).padStart(2, '0'))
    .join('')}`
}

export function oklchToHex([lightness, chroma, hue]: Oklch): string {
  return rgbToHex(oklchToRgb(lightness, chroma, hue))
}

// `share` of the first colour and the rest of the second, in oklch, with the
// hue taking the shorter way round, as CSS color-mix(in oklch, …) mixes.
export function mixOklch(first: Oklch, second: Oklch, share: number): Oklch {
  const [firstHue, secondHue] =
    second[2] - first[2] > 180
      ? [first[2] + 360, second[2]]
      : first[2] - second[2] > 180
        ? [first[2], second[2] + 360]
        : [first[2], second[2]]
  const mix = (one: number, other: number) => one * share + other * (1 - share)

  return [mix(first[0], second[0]), mix(first[1], second[1]), mix(firstHue, secondHue) % 360]
}

export interface ThemeAccent {
  // The tint behind a selected row, tab or mailbox.
  soft: string
  // Accent-coloured text: the accent, made lighter on the dark theme or
  // darker on the light one until it reads at 4.5:1 on the soft tint and
  // on the backgrounds.
  text: string
}

export type AccentPalette = Record<keyof typeof themeSurfaces, ThemeAccent>

function themeAccent(accent: string, theme: keyof typeof themeSurfaces): ThemeAccent {
  const [lightness, chroma, hue] = hexToOklch(accent)
  const [background] = themeSurfaces[theme]
  // The background has almost no chroma, so its hue counts for nothing: the
  // tint keeps the accent's hue, not a blue that shifts it.
  const soft = oklchToHex(
    mixOklch([lightness, chroma, hue], [background[0], background[1], hue], accentSoftShare)
  )
  const behind = [
    parseHexColor(soft) ?? white,
    ...themeSurfaces[theme].map(([surfaceLightness, surfaceChroma, surfaceHue]) =>
      oklchToRgb(surfaceLightness, surfaceChroma, surfaceHue)
    )
  ]
  const reads = (color: RgbColor) =>
    behind.every((background) => contrastRatio(color, background) >= minimumTextContrast)

  if (reads(parseHexColor(accent) ?? white)) {
    return { soft, text: accent.toLowerCase() }
  }

  // Lighter on the dark theme, darker on the light one, a step at a time.
  // White and black read on every tint, so it ends.
  const step = theme === 'dark' ? 0.01 : -0.01

  for (let candidate = lightness + step; candidate > 0 && candidate < 1; candidate += step) {
    const color = oklchToRgb(candidate, chroma, hue)

    if (reads(color)) {
      return { soft, text: rgbToHex(color) }
    }
  }

  return { soft, text: theme === 'dark' ? '#ffffff' : '#000000' }
}

// The soft tint and the text colour of an accent, for each theme.
export function accentPalette(accent: string): AccentPalette {
  return { dark: themeAccent(accent, 'dark'), light: themeAccent(accent, 'light') }
}

// The text colour on the accent: white or near-black, whichever reads
// better.
export function accentForeground(text: string): string {
  const color = parseHexColor(text) ?? white
  const onWhite = contrastRatio(color, white)
  const onDark = contrastRatio(color, parseHexColor(darkText) ?? white)

  return onWhite >= onDark ? '#ffffff' : darkText
}
