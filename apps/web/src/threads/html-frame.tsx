import { Button, cn } from '@couriercrow/ui'
import { ImageOff } from 'lucide-react'
import type { ReactNode } from 'react'
import { type RefObject, useLayoutEffect, useMemo, useRef, useState } from 'react'

import { useShowsImages } from '../image-setting'
import { findMailEdges } from './find-mail-edges'
import { mailSandbox, prepareMailHtml } from './prepare-mail-html'

type MailSize = {
  boxWidth: number
  height: number
  // The part that shows of a mail with blank margins on both sides.
  trimmed: { left: number; width: number } | null
  width: number
}

type HtmlFrameProps = {
  html: string
  title: string
  // Shown instead of the frame when the HTML cannot be made safe.
  unsafe: ReactNode
}

const measurePauseInMilliseconds = 100
// The padding prepareMailHtml puts around a mail.
const mailPadding = 12

// Shows the HTML of a message in a sandboxed iframe: no scripts, no forms, no
// access to this page. The frame is as tall as the mail, so it scrolls with the
// page, and a mail that is too wide is shrunk to fit.
export function HtmlFrame({ html, title, unsafe }: HtmlFrameProps) {
  const showsImages = useShowsImages()
  // Show images was pressed for this one message.
  const [isAllowedHere, setIsAllowedHere] = useState(false)
  const allowImages = showsImages || isAllowedHere
  const mail = useMemo(() => prepareMailHtml(html, { allowImages }), [allowImages, html])

  const [isFullSize, setIsFullSize] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const frame = useRef<HTMLIFrameElement>(null)
  const size = useMailSize(box, frame, mail._tag === 'Html' ? mail.srcdoc : null)
  const isShrunk = size !== undefined && size.width > size.boxWidth
  const scale = isShrunk && !isFullSize ? size.boxWidth / size.width : 1

  if (mail._tag === 'Unsafe') {
    return <>{unsafe}</>
  }

  return (
    <div className="flex flex-col gap-2">
      {mail.blockedSomething && !allowImages ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-muted px-3 py-2 text-sm">
          <span className="flex items-center gap-2 text-muted-foreground">
            <ImageOff aria-hidden="true" className="size-4 shrink-0" />
            Images from the internet are blocked.
          </span>

          <Button
            onClick={() => {
              setIsAllowedHere(true)
            }}
            variant="outline"
          >
            Show images
          </Button>
        </div>
      ) : null}

      {isShrunk ? (
        <button
          aria-pressed={isFullSize}
          className="min-h-11 self-start rounded-sm text-xs text-muted-foreground underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-accent md:min-h-0"
          onClick={() => {
            setIsFullSize((current) => !current)
          }}
          type="button"
        >
          {isFullSize ? 'Fit to width' : 'Show full size'}
        </button>
      ) : null}

      {/* In the light theme the frame has no visible edge, so its text lines up
          with the text around it. In the dark one it is a white sheet. */}
      <div className="-ml-3 w-[calc(100%+1.5rem)] md:-mt-2 dark:mt-0 dark:ml-0 dark:w-full" ref={box}>
        <div
          className={cn(
            'overflow-y-hidden rounded-md bg-white',
            isFullSize ? 'overflow-x-auto' : 'overflow-x-hidden'
          )}
          style={
            size === undefined
              ? undefined
              : { height: size.height * scale, width: size.trimmed?.width }
          }
        >
          <iframe
            className="block h-40 w-full origin-top-left"
            ref={frame}
            sandbox={mailSandbox}
            srcDoc={mail.srcdoc}
            style={
              size === undefined
                ? undefined
                : {
                    height: size.height,
                    marginLeft: size.trimmed === null ? undefined : -size.trimmed.left,
                    maxWidth: 'none',
                    transform: scale === 1 ? undefined : `scale(${scale})`,
                    width: size.width
                  }
            }
            title={title}
          />
        </div>
      </div>
    </div>
  )
}

// How large the mail is, or undefined until it can be read. A mail that cannot
// get as narrow as the box, such as a receipt of a fixed width on a phone, is
// wider than the box. Measured while the mail loads, once all of it has, and
// when the box gets another width. Not on every change inside: a mail with
// parts as tall as its frame would then grow without end.
function useMailSize(
  box: RefObject<HTMLDivElement | null>,
  frame: RefObject<HTMLIFrameElement | null>,
  srcdoc: string | null
) {
  const [size, setSize] = useState<MailSize>()

  // A layout effect, so it listens before the mail can have loaded.
  useLayoutEffect(() => {
    const boxElement = box.current
    const frameElement = frame.current

    if (boxElement === null || frameElement === null || srcdoc === null) {
      return
    }

    let boxWidth = boxElement.clientWidth

    function measure() {
      const content = frameElement?.contentDocument

      // Before the mail is there, the frame holds an empty page.
      if (!frameElement || content?.URL !== 'about:srcdoc') {
        return
      }

      const shownWidth = frameElement.style.width

      // At the width of the box first, so a mail with a layout for phones
      // uses it. Only what still sticks out makes the frame wider.
      frameElement.style.width = `${boxWidth}px`

      const width = Math.max(boxWidth, content.documentElement.scrollWidth)

      frameElement.style.width = `${width}px`

      const height = Math.ceil(
        Math.max(
          content.documentElement.getBoundingClientRect().height,
          content.body?.getBoundingClientRect().height ?? 0
        )
      )

      const trimmed = width === boxWidth ? trimMargins(findMailEdges(content), width) : null

      // React writes the width, and only when it has changed.
      frameElement.style.width = shownWidth

      if (height > 0 && boxWidth > 0) {
        setSize({ boxWidth, height, trimmed, width })
      }
    }

    const timer = setInterval(measure, measurePauseInMilliseconds)

    function handleLoad() {
      clearInterval(timer)
      measure()
    }

    const observer = new ResizeObserver(() => {
      if (boxElement.clientWidth !== boxWidth) {
        boxWidth = boxElement.clientWidth
        measure()
      }
    })

    frameElement.addEventListener('load', handleLoad)
    observer.observe(boxElement)

    return () => {
      clearInterval(timer)
      frameElement.removeEventListener('load', handleLoad)
      observer.disconnect()
    }
  }, [box, frame, srcdoc])

  return size
}

// A mail of a fixed width is centred by its sender. Its blank margins are left
// out, so it starts where the text around it does. The frame keeps its width:
// in a narrower one the mail could switch to its layout for phones. A mail that
// comes close to either side uses the width, and stays as it is.
function trimMargins(
  edges: ReturnType<typeof findMailEdges>,
  width: number
): MailSize['trimmed'] {
  if (
    edges === null ||
    edges.left <= mailPadding * 2 ||
    width - edges.right <= mailPadding * 2
  ) {
    return null
  }

  return {
    left: edges.left - mailPadding,
    width: edges.right - edges.left + mailPadding * 2
  }
}
