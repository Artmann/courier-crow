import { Button } from '@couriercrow/ui'
import { useEffect, useState } from 'react'

// Loads the next page when it scrolls into view, or when pressed.
export function LoadMore({
  isLoading,
  onLoad
}: {
  isLoading: boolean
  onLoad: () => void
}) {
  const [sentinel, setSentinel] = useState<HTMLDivElement | null>(null)

  useEffect(() => {
    if (
      sentinel === null ||
      isLoading ||
      typeof IntersectionObserver === 'undefined'
    ) {
      return
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          onLoad()
        }
      },
      { rootMargin: '200px' }
    )

    observer.observe(sentinel)

    return () => {
      observer.disconnect()
    }
  }, [isLoading, onLoad, sentinel])

  return (
    <div className="flex justify-center p-3" ref={setSentinel}>
      <Button disabled={isLoading} onClick={onLoad} variant="ghost">
        {isLoading ? 'Loading more' : 'Load more'}
      </Button>
    </div>
  )
}
