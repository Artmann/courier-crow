// The scrolling to the newest message, bundled for the browser test with Bun's
// bundler (see the test:browser script).
import { useRef } from 'react'
import { createRoot } from 'react-dom/client'

import { useNewestInView } from '../src/threads/use-newest-in-view'

function Thread({ heights }: { heights: number[] }) {
  const scroller = useRef<HTMLDivElement>(null)

  useNewestInView(scroller, true, true)

  // Laid out as the thread view is: beside a panel, in a row as tall as the
  // screen, which the messages stick out of.
  return (
    <div ref={scroller} style={{ display: 'flex', height: 500, overflowY: 'auto' }}>
      <div style={{ flex: 1 }}>
        <div>
          {heights.map((height, index) => (
            <div data-message={index} key={index} style={{ height }} />
          ))}
        </div>
      </div>
    </div>
  )
}

Object.assign(window, {
  renderThread: (heights: number[]) => {
    const container = document.createElement('div')

    document.body.append(container)
    createRoot(container).render(<Thread heights={heights} />)
  }
})
