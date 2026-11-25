import { useEffect } from 'react'

export function useUnreadTitle(unreadTotal: number): void {
  useEffect(() => {
    document.title = unreadTotal > 0 ? `(${unreadTotal}) Courier Crow` : 'Courier Crow'
  }, [unreadTotal])
}
