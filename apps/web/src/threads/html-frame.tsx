import { Button } from '@mailbox/ui'
import { ImageOff } from 'lucide-react'
import { useMemo, useState } from 'react'

import { prepareMailHtml } from './prepare-mail-html'

type HtmlFrameProps = {
  html: string
  title: string
}

// Shows the HTML of a message in an iframe with an empty sandbox: no scripts,
// no forms, no access to this page. The frame has a fixed height and scrolls
// on its own, because nothing inside it can report how tall it is.
export function HtmlFrame({ html, title }: HtmlFrameProps) {
  const [allowImages, setAllowImages] = useState(false)

  const blocked = useMemo(
    () => prepareMailHtml(html, { allowImages: false }),
    [html]
  )
  const shown = useMemo(
    () => (allowImages ? prepareMailHtml(html, { allowImages: true }) : blocked),
    [allowImages, blocked, html]
  )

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
        sandbox=""
        srcDoc={shown.srcdoc}
        title={title}
      />
    </div>
  )
}
