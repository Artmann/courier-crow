import { defaultAppName } from '@couriercrow/core/mail-rules'
import { useEffect } from 'react'

export function useUnreadTitle(unreadTotal: number, name: string = defaultAppName): void {
  useEffect(() => {
    document.title = unreadTotal > 0 ? `(${unreadTotal}) ${name}` : name
  }, [name, unreadTotal])
}
