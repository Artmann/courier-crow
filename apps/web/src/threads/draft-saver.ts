import { createDraft, updateDraft } from '../api/actions'
import { ApiError } from '../api/client'
import type { DraftBody } from '../api/types'

export type SaverStatus = 'error' | 'idle' | 'saved' | 'saving'

type DraftSaverOptions = {
  delayInMilliseconds: number
  // The id of a draft that exists already, or null.
  draftId: string | null
  // The mailbox a new draft is created in.
  getAddress: () => string
  getBody: () => DraftBody
  onConflict: (message: string) => void
  onStatus: (status: SaverStatus, message?: string) => void
}

// Keeps one draft on the server in step with the form. The first change
// creates the draft. Later changes save a short while after the last one.
// Saves never overlap: a change made during a save is saved right after it.
export class DraftSaver {
  private conflict = false
  private dirty = false
  private disposed = false
  private id: string | null
  private running: Promise<void> | null = null
  private timer: ReturnType<typeof setTimeout> | null = null

  private readonly options: DraftSaverOptions

  constructor(options: DraftSaverOptions) {
    this.id = options.draftId
    this.options = options
  }

  get draftId(): string | null {
    return this.id
  }

  get hasUnsavedChanges(): boolean {
    return this.dirty || this.running !== null
  }

  // Undoes dispose. React runs an effect and its cleanup twice in development.
  activate() {
    this.disposed = false
  }

  dispose() {
    this.disposed = true
    this.clearTimer()
  }

  // Saves what is pending and gives back the id of the draft. Rejects when the
  // save fails.
  async flush(): Promise<string> {
    this.clearTimer()

    for (;;) {
      if (this.running !== null) {
        await this.running.catch(() => undefined)

        continue
      }

      if (this.id !== null && !this.dirty) {
        return this.id
      }

      const run = this.save()

      this.running = run

      try {
        await run
      } finally {
        this.running = null
      }
    }
  }

  markChanged() {
    if (this.conflict) {
      return
    }

    this.dirty = true
    this.clearTimer()

    if (this.id === null && this.running === null) {
      void this.flush().catch(() => undefined)

      return
    }

    this.timer = setTimeout(() => {
      this.timer = null
      void this.flush().catch(() => undefined)
    }, this.options.delayInMilliseconds)
  }

  private clearTimer() {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private report(status: SaverStatus, message?: string) {
    if (!this.disposed) {
      this.options.onStatus(status, message)
    }
  }

  private async save(): Promise<void> {
    const body = this.options.getBody()

    this.dirty = false
    this.report('saving')

    try {
      if (this.id === null) {
        this.id = (await createDraft(this.options.getAddress(), body)).id
      } else {
        await updateDraft(this.id, body)
      }
    } catch (error) {
      this.dirty = true

      if (error instanceof ApiError && error.status === 409) {
        this.conflict = true

        if (!this.disposed) {
          this.options.onConflict(error.message)
        }
      } else {
        this.report(
          'error',
          error instanceof Error
            ? error.message
            : 'The draft could not be saved. Try again.'
        )
      }

      throw error
    }

    this.report('saved')
  }
}
