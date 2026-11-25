import { accentColorProblem, defaultAppName, maxBrandNameLength } from '@couriercrow/core'
import { Context, Layer } from 'effect'

// app.branding of mail.config.ts. Deploy fills it into the Worker variables
// BRANDING_NAME and BRANDING_ACCENT_COLOR; /api/me gives it to the web app.
// Values the config would refuse fall back to Courier Crow and its accent.

export interface AppBranding {
  // A hex colour, or null for the web app's own accent.
  accentColor: string | null
  name: string
}

export const Branding = Context.Reference<AppBranding>('Branding', {
  defaultValue: () => ({ accentColor: null, name: defaultAppName })
})

// Control characters, and the line and paragraph separators.
const lineBreakPattern = /[\p{Cc}\p{Zl}\p{Zp}]/u

export function brandingFrom(
  name: string | undefined,
  accentColor: string | undefined
): AppBranding {
  const trimmedName = (name ?? '').trim()
  const trimmedColor = (accentColor ?? '').trim()
  const usableName =
    trimmedName !== '' &&
    !lineBreakPattern.test(trimmedName) &&
    [...trimmedName].length <= maxBrandNameLength

  return {
    accentColor:
      trimmedColor !== '' && accentColorProblem(trimmedColor) === undefined ? trimmedColor : null,
    name: usableName ? trimmedName : defaultAppName
  }
}

export function brandingLayer(
  name: string | undefined,
  accentColor: string | undefined
): Layer.Layer<never> {
  return Layer.succeed(Branding, brandingFrom(name, accentColor))
}
