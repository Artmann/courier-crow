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

function pause(milliseconds: number) {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds)
  })
}

describe('NoteSaver', () => {
  it('saves a changed note once, and nothing when it did not change', async () => {
    const saved: string[] = []
    const statuses: string[] = []
    const saver = new NoteSaver({
      delayInMilliseconds: 10_000,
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
      delayInMilliseconds: 10_000,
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

  it('saves a short while after the last change, once', async () => {
    const saved: string[] = []
    const saver = new NoteSaver({
      delayInMilliseconds: 20,
      initial: '',
      onStatus: () => undefined,
      save: (note) => {
        saved.push(note)

        return Promise.resolve()
      }
    })

    saver.change('A')
    await pause(10)
    saver.change('AB')
    await pause(10)

    expect({ isUnsaved: saver.hasUnsavedChanges, saved }).toEqual({ isUnsaved: true, saved: [] })

    await pause(30)

    expect({ isUnsaved: saver.hasUnsavedChanges, saved }).toEqual({
      isUnsaved: false,
      saved: ['AB']
    })
  })

  it('makes a last save of pending text when it is closed, and rejects when that fails', async () => {
    const saved: string[] = []
    const statuses: string[] = []
    const saver = new NoteSaver({
      delayInMilliseconds: 10_000,
      initial: '',
      onStatus: (status) => {
        statuses.push(status)
      },
      save: (note) => {
        saved.push(note)

        return note === 'Fails' ? Promise.reject(new Error('The server is busy.')) : Promise.resolve()
      }
    })

    saver.change('Kept')
    await saver.disposeAndFlush()

    const failing = new NoteSaver({
      delayInMilliseconds: 10_000,
      initial: '',
      onStatus: () => undefined,
      save: (note) => {
        saved.push(note)

        return Promise.reject(new Error('The server is busy.'))
      }
    })

    failing.change('Fails')

    expect({
      failure: await failing.disposeAndFlush().then(
        () => null,
        (error: unknown) => (error instanceof Error ? error.message : null)
      ),
      isUnsaved: failing.hasUnsavedChanges,
      saved,
      statuses
    }).toEqual({
      failure: 'The server is busy.',
      isUnsaved: true,
      saved: ['Kept', 'Fails'],
      // A closed saver reports nothing.
      statuses: []
    })
  })

  it('takes a note stored by someone else only while nothing typed waits to be saved', async () => {
    const saved: string[] = []
    const saver = new NoteSaver({
      delayInMilliseconds: 10_000,
      initial: 'Old',
      onStatus: () => undefined,
      save: (note) => {
        saved.push(note)

        return Promise.resolve()
      }
    })

    const whileIdle = saver.adopt('Theirs')

    saver.change('Theirs and mine')

    const whileTyping = saver.adopt('Theirs again')

    await saver.disposeAndFlush()

    expect({ saved, whileIdle, whileTyping }).toEqual({
      saved: ['Theirs and mine'],
      whileIdle: true,
      whileTyping: false
    })
  })

  it('reports a failed save with its message and tries again on the next save', async () => {
    const statuses: string[] = []
    let shouldFail = true
    const saver = new NoteSaver({
      delayInMilliseconds: 10_000,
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
