import {
  accentForeground,
  accentPalette,
  defaultAppName,
  parseHexColor
} from '@couriercrow/core/mail-rules'
import { useEffect } from 'react'

import type { Me } from '../api/types'

// app.branding, as /api/me gives it. The config checked the colour, so here
// it only has to be a colour.

export function appNameOf(me: Me | undefined): string {
  return me?.branding?.name ?? defaultAppName
}

// The accent of app.branding replaces the web app's own in both themes,
// with a readable text colour on it, and per theme a soft tint for selected
// rows and accent-coloured text that reads at 4.5:1 on that tint.
// styles.css picks the values of the theme. Without one, its colours stay.
export function useAccentColor(accentColor: string | null | undefined): void {
  useEffect(() => {
    if (accentColor === null || accentColor === undefined || parseHexColor(accentColor) === undefined) {
      return
    }

    const style = document.documentElement.style
    const palette = accentPalette(accentColor)
    const properties: Record<string, string> = {
      '--accent': accentColor,
      '--accent-foreground': accentForeground(accentColor),
      '--accent-soft-dark': palette.dark.soft,
      '--accent-soft-light': palette.light.soft,
      '--accent-text-dark': palette.dark.text,
      '--accent-text-light': palette.light.text
    }

    for (const [name, value] of Object.entries(properties)) {
      style.setProperty(name, value)
    }

    return () => {
      for (const name of Object.keys(properties)) {
        style.removeProperty(name)
      }
    }
  }, [accentColor])
}
