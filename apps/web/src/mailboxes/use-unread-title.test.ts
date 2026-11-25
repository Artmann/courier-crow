import { describe, expect, it } from 'bun:test'
import { renderHook } from '@testing-library/react'

import { useUnreadTitle } from './use-unread-title'

describe('useUnreadTitle', () => {
  it('puts the unread total in the page title', () => {
    renderHook(() => useUnreadTitle(3))

    expect(document.title).toEqual('(3) Courier Crow')
  })

  it('shows only the name when nothing is unread', () => {
    renderHook(() => useUnreadTitle(0))

    expect(document.title).toEqual('Courier Crow')
  })

  it('uses the name of the app when it has one', () => {
    renderHook(() => useUnreadTitle(4, 'Acme Mail'))

    expect(document.title).toEqual('(4) Acme Mail')
  })

  it('updates the title when the total changes', () => {
    const { rerender } = renderHook(({ total }) => useUnreadTitle(total), {
      initialProps: { total: 2 }
    })

    expect(document.title).toEqual('(2) Courier Crow')

    rerender({ total: 0 })

    expect(document.title).toEqual('Courier Crow')
  })
})
