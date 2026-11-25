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
    [0.19, 0.012, 255],
    [0.22, 0.014, 255]
  ],
  light: [
    [0.975, 0.004, 255],
    [0.995, 0.002, 255]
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

// The text colour on the accent: white or near-black, whichever reads
// better.
export function accentForeground(text: string): string {
  const color = parseHexColor(text) ?? white
  const onWhite = contrastRatio(color, white)
  const onDark = contrastRatio(color, parseHexColor(darkText) ?? white)

  return onWhite >= onDark ? '#ffffff' : darkText
}
