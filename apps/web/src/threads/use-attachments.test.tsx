import { describe, expect, it } from 'bun:test'
import { act, renderHook } from '@testing-library/react'

import { useAttachments } from './use-attachments'

function setup() {
  let changes = 0
  let uploads = 0

  const view = renderHook(() =>
    useAttachments({
      attachments: [
        { contentType: 'text/plain', filename: 'kept.txt', id: 'a1', sizeInBytes: 4 }
      ],
      getAddress: () => 'hello@acme.dev',
      onChanged: () => {
        changes += 1
      },
      uploadFile: () => {
        uploads += 1

        return Promise.resolve({ id: 'a2' })
      }
    })
  )

  return {
    changes: () => changes,
    uploads: () => uploads,
    view
  }
}

describe('useAttachments', () => {
  it('does not count a change when an unknown key is removed', () => {
    const { changes, view } = setup()

    act(() => {
      view.result.current.remove('no-such-key')
    })

    expect(changes()).toEqual(0)
    expect(view.result.current.entries).toHaveLength(1)
  })

  it('counts a change when an uploaded attachment is removed, once', () => {
    const { changes, view } = setup()

    act(() => {
      view.result.current.remove('a1')
      view.result.current.remove('a1')
    })

    expect(changes()).toEqual(1)
    expect(view.result.current.entries).toHaveLength(0)
  })
})
