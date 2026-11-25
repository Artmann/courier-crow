import { Button } from '@couriercrow/ui'
import { ImageOff } from 'lucide-react'
import type { ReactNode } from 'react'
import { useMemo, useState } from 'react'

import { prepareMailHtml } from './prepare-mail-html'

type HtmlFrameProps = {
  html: string
  title: string
  // Shown instead of the frame when the HTML cannot be made safe.
  unsafe: ReactNode
}

// Shows the HTML of a message in a sandboxed iframe: no scripts, no forms, no
// access to this page. The frame has a fixed height and scrolls
// on its own, because nothing inside it can report how tall it is.
export function HtmlFrame({ html, title, unsafe }: HtmlFrameProps) {
  const [allowImages, setAllowImages] = useState(false)

  const blocked = useMemo(
    () => prepareMailHtml(html, { allowImages: false }),
    [html]
  )
  const shown = useMemo(
    () => (allowImages ? prepareMailHtml(html, { allowImages: true }) : blocked),
    [allowImages, blocked, html]
  )

  if (blocked._tag === 'Unsafe' || shown._tag === 'Unsafe') {
    return <>{unsafe}</>
  }

  return (
    <div className="flex flex-col gap-2">
      {blocked.blockedSomething && !allowImages ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-muted px-3 py-2 text-sm">
          <span className="flex items-center gap-2 text-muted-foreground">
            <ImageOff aria-hidden="true" className="size-4 shrink-0" />
            Images from the internet are blocked.
          </span>

          <Button
            onClick={() => {
              setAllowImages(true)
            }}
            variant="outline"
          >
            Show images
          </Button>
        </div>
      ) : null}

      <iframe
        className="h-[32rem] max-h-[70dvh] w-full rounded-md border border-border bg-white"
        // Without allow-scripts nothing in the mail runs, so a tab opens only
        // when the reader clicks a link. allow-popups lets that click open a
        // tab. allow-popups-to-escape-sandbox lets the page in it work
        // normally. prepareMailHtml gives every link noopener, noreferrer
        // and no referrer policy, so the tab has no opener, no referrer and
        // none of this app's origin. Never add allow-scripts,
        // allow-same-origin, allow-forms, allow-modals or allow-top-navigation.
        sandbox="allow-popups allow-popups-to-escape-sandbox"
        srcDoc={shown.srcdoc}
        title={title}
      />
    </div>
  )
}
