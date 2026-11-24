import type { SaverStatus } from '../threads/draft-saver'

type NoteSaverOptions = {
  // The note as it is stored.
  initial: string
  onStatus: (status: SaverStatus, message?: string) => void
  save: (note: string) => Promise<void>
}

// Keeps the note of a contact in step with what was typed, like the draft
// saver does for drafts: saves never overlap, and a note changed during a
// save is saved right after it, only the latest one. A failed save keeps the
// text where it is and says why; the next save tries again.
export class NoteSaver {
  private running: Promise<void> | null = null
  private saved: string
  private wanted: string | null = null

  private readonly options: NoteSaverOptions

  constructor(options: NoteSaverOptions) {
    this.options = options
    this.saved = options.initial
  }

  async save(note: string): Promise<void> {
    this.wanted = note

    if (this.running !== null) {
      return this.running
    }

    const run = this.drain()

    this.running = run

    try {
      await run
    } finally {
      this.running = null
    }
  }

  private async drain(): Promise<void> {
    while (this.wanted !== null && this.wanted !== this.saved) {
      const note = this.wanted

      this.wanted = null
      this.options.onStatus('saving')

      try {
        await this.options.save(note)
        this.saved = note
      } catch (error) {
        this.wanted = null
        this.options.onStatus(
          'error',
          error instanceof Error ? error.message : 'The note could not be saved. Try again.'
        )

        return
      }

      if (this.wanted === null || this.wanted === this.saved) {
        this.options.onStatus('saved')
      }
    }

    this.wanted = null
  }
}
