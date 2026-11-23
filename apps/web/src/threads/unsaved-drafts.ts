import type { Attachment } from '../api/types'

// What a compose form held when its last save failed on the way out.
export type UnsavedDraft = {
  attachments: Attachment[]
  cc: string[]
  draftId: string | null
  // Why the save failed, as the API or the network said it.
  message: string
  replyToMessageId: string | undefined
  subject: string
  text: string
  to: string[]
}

const capacity = 10

// Kept in memory for this page only. The oldest entry goes when there are more
// than ten.
const unsaved = new Map<string, UnsavedDraft>()

export function forgetUnsaved(key: string) {
  unsaved.delete(key)
}

export function readUnsaved(key: string): UnsavedDraft | undefined {
  return unsaved.get(key)
}

export function rememberUnsaved(key: string, draft: UnsavedDraft) {
  unsaved.delete(key)
  unsaved.set(key, draft)

  for (const oldest of unsaved.keys()) {
    if (unsaved.size <= capacity) {
      break
    }

    unsaved.delete(oldest)
  }
}
