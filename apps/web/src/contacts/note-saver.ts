import type { SaverStatus } from '../threads/draft-saver'

type NoteSaverOptions = {
  // A change is saved this long after the last one.
  delayInMilliseconds: number
  // The note as it is stored.
  initial: string
  onStatus: (status: SaverStatus, message?: string) => void
  save: (note: string) => Promise<void>
}

// Keeps the note of a contact in step with what was typed, like the draft
// saver does for drafts: a change is saved a short while after the last one,
// or at once with save(); saves never overlap, and a note changed during a
// save is saved right after it, only the latest one. A failed save keeps the
// text where it is and says why; the next save tries again. A conflicted
// saver (someone else changed the note) saves nothing more at all.
export class NoteSaver {
  private conflicted = false
  private disposed = false
  private latest: string
  private running: Promise<void> | null = null
  private saved: string
  private timer: ReturnType<typeof setTimeout> | null = null

  private readonly options: NoteSaverOptions

  constructor(options: NoteSaverOptions) {
    this.latest = options.initial
    this.options = options
    this.saved = options.initial
  }

  get hasUnsavedChanges(): boolean {
    return this.latest !== this.saved || this.running !== null
  }

  // Someone else changed the note since it was read: nothing more is sent
  // until the page is reloaded.
  get isConflicted(): boolean {
    return this.conflicted
  }

  // The note as last typed.
  get note(): string {
    return this.latest
  }

  // Undoes dispose. React runs an effect and its cleanup twice in development.
  activate() {
    this.disposed = false
  }

  // Takes a note that was stored by someone else as the one on the server,
  // when nothing typed here is waiting to be saved. False when something is.
  adopt(note: string): boolean {
    if (this.hasUnsavedChanges || this.timer !== null) {
      return false
    }

    this.latest = note
    this.saved = note

    return true
  }

  // A change that was typed: saved once typing stops for a moment.
  change(note: string) {
    if (this.disposed) {
      return
    }

    this.latest = note
    this.clearTimer()

    if (this.conflicted) {
      return
    }

    this.timer = setTimeout(() => {
      this.timer = null
      void this.save(this.latest)
    }, this.options.delayInMilliseconds)
  }

  dispose() {
    this.disposed = true
    this.clearTimer()
  }

  // Stops the saver and makes the one last save of what is pending. Rejects
  // when that save fails. A conflicted saver makes none.
  async disposeAndFlush(): Promise<void> {
    this.dispose()

    while (this.running !== null) {
      await this.running.catch(() => undefined)
    }

    if (this.conflicted) {
      return
    }

    await this.drain()
  }

  // Someone else changed the note: from now on nothing is saved. The text
  // stays as typed and the last status stays, until the page is reloaded.
  markConflicted() {
    this.conflicted = true
    this.clearTimer()
  }

  // Saves the note now. A failure is reported, not thrown.
  async save(note: string): Promise<void> {
    this.latest = note
    this.clearTimer()

    if (this.conflicted) {
      return
    }

    if (this.running !== null) {
      return this.running.catch(() => undefined)
    }

    await this.drain().catch(() => undefined)
  }

  private clearTimer() {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private async drain(): Promise<void> {
    const run = this.saveLatest()

    this.running = run

    try {
      await run
    } finally {
      this.running = null
    }
  }

  private report(status: SaverStatus, message?: string) {
    if (!this.disposed) {
      this.options.onStatus(status, message)
    }
  }

  private async saveLatest(): Promise<void> {
    if (this.latest === this.saved) {
      return
    }

    while (this.latest !== this.saved && !this.conflicted) {
      const note = this.latest

      this.report('saving')

      try {
        await this.options.save(note)
        this.saved = note
      } catch (error) {
        this.report(
          'error',
          error instanceof Error ? error.message : 'The note could not be saved. Try again.'
        )

        throw error
      }
    }

    if (this.conflicted) {
      return
    }

    this.report('saved')
  }
}
