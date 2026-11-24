import { describe, expect, it } from 'bun:test'

import { NoteSaver } from './note-saver'

function deferred() {
  let resolve: () => void = () => undefined
  let reject: (error: Error) => void = () => undefined
  const promise = new Promise<void>((settle, fail) => {
    resolve = settle
    reject = fail
  })

  return { promise, reject, resolve }
}

describe('NoteSaver', () => {
  it('saves a changed note once, and nothing when it did not change', async () => {
    const saved: string[] = []
    const statuses: string[] = []
    const saver = new NoteSaver({
      initial: 'Old',
      onStatus: (status) => {
        statuses.push(status)
      },
      save: (note) => {
        saved.push(note)

        return Promise.resolve()
      }
    })

    await saver.save('Old')
    await saver.save('New')
    await saver.save('New')

    expect({ saved, statuses }).toEqual({ saved: ['New'], statuses: ['saving', 'saved'] })
  })

  it('saves a change made during a save right after it, never two at once', async () => {
    const saved: string[] = []
    const first = deferred()
    const saver = new NoteSaver({
      initial: '',
      onStatus: () => undefined,
      save: (note) => {
        saved.push(note)

        return saved.length === 1 ? first.promise : Promise.resolve()
      }
    })

    const one = saver.save('A')
    const two = saver.save('AB')
    const three = saver.save('ABC')

    expect(saved).toEqual(['A'])

    first.resolve()
    await Promise.all([one, two, three])

    expect(saved).toEqual(['A', 'ABC'])
  })

  it('reports a failed save with its message and tries again on the next save', async () => {
    const statuses: string[] = []
    let shouldFail = true
    const saver = new NoteSaver({
      initial: '',
      onStatus: (status, message) => {
        statuses.push(message === undefined ? status : `${status}: ${message}`)
      },
      save: () =>
        shouldFail
          ? Promise.reject(new Error('A note can be at most 2,000 characters.'))
          : Promise.resolve()
    })

    await saver.save('Too long')
    shouldFail = false
    await saver.save('Too long')

    expect(statuses).toEqual([
      'saving',
      'error: A note can be at most 2,000 characters.',
      'saving',
      'saved'
    ])
  })
})
