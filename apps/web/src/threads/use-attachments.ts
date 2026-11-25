import { encodedSizeInBytes } from '@couriercrow/core/mail-rules'
import { useEffect, useRef, useState } from 'react'

import { uploadAttachment, type UploadFile } from '../api/actions'
import type { Attachment } from '../api/types'
import { attachmentLimitMessage } from './compose-helpers'

// A file that is uploading, uploaded or failed. "attachment" is set once the
// upload is done.
export type UploadEntry = {
  attachment: Attachment | null
  error: string | null
  filename: string
  key: string
  progress: number
  sizeInBytes: number
}

type UseAttachmentsOptions = {
  attachments: Attachment[]
  // The mailbox the files are uploaded to.
  getAddress: () => string
  // An attachment was added or removed.
  onChanged: () => void
  uploadFile: UploadFile | undefined
}

export function useAttachments({
  attachments,
  getAddress,
  onChanged,
  uploadFile = uploadAttachment
}: UseAttachmentsOptions) {
  const [entries, setEntries] = useState<UploadEntry[]>(() =>
    attachments.map((attachment) => ({
      attachment,
      error: null,
      filename: attachment.filename,
      key: attachment.id,
      progress: 1,
      sizeInBytes: attachment.sizeInBytes
    }))
  )
  const [limitError, setLimitError] = useState<string | null>(null)

  // The list as of now. The state is one render behind, and a save that starts
  // right after a change must see the change.
  const entriesReference = useRef(entries)
  const controllers = useRef(new Map<string, AbortController>())
  const nextKey = useRef(0)

  // Uploads that are still running when the form goes away are stopped.
  useEffect(() => {
    const running = controllers.current

    return () => {
      for (const controller of running.values()) {
        controller.abort()
      }

      running.clear()
    }
  }, [])

  function update(change: (current: UploadEntry[]) => UploadEntry[]) {
    entriesReference.current = change(entriesReference.current)
    setEntries(entriesReference.current)
  }

  function add(files: File[]) {
    if (files.length === 0) {
      return
    }

    // Failed uploads are not part of the message. Sizes count as sent.
    const attached = entriesReference.current
      .filter((entry) => entry.error === null)
      .reduce((sum, entry) => sum + encodedSizeInBytes(entry.sizeInBytes), 0)
    const added = files.reduce(
      (sum, file) => sum + encodedSizeInBytes(file.size),
      0
    )
    const message = attachmentLimitMessage(attached + added)

    setLimitError(message)

    if (message !== null) {
      return
    }

    const address = getAddress()

    for (const file of files) {
      nextKey.current += 1

      const controller = new AbortController()
      const key = `upload-${nextKey.current}`

      controllers.current.set(key, controller)
      update((current) => [
        ...current,
        {
          attachment: null,
          error: null,
          filename: file.name,
          key,
          progress: 0,
          sizeInBytes: file.size
        }
      ])

      uploadFile(
        address,
        file,
        (progress) => {
          update((current) =>
            current.map((entry) =>
              entry.key === key ? { ...entry, progress } : entry
            )
          )
        },
        controller.signal
      ).then(
        ({ id }) => {
          controllers.current.delete(key)

          if (
            controller.signal.aborted ||
            !entriesReference.current.some((entry) => entry.key === key)
          ) {
            return
          }

          update((current) =>
            current.map((entry) =>
              entry.key === key
                ? {
                    ...entry,
                    attachment: {
                      contentType: file.type,
                      filename: file.name,
                      id,
                      sizeInBytes: file.size
                    },
                    progress: 1
                  }
                : entry
            )
          )
          onChanged()
        },
        (error: unknown) => {
          controllers.current.delete(key)

          if (controller.signal.aborted) {
            return
          }

          update((current) =>
            current.map((entry) =>
              entry.key === key
                ? {
                    ...entry,
                    error:
                      error instanceof Error
                        ? error.message
                        : 'The file could not be uploaded. Try again.'
                  }
                : entry
            )
          )
        }
      )
    }
  }

  function remove(key: string) {
    const entry = entriesReference.current.find((item) => item.key === key)

    if (entry === undefined) {
      return
    }

    controllers.current.get(key)?.abort()
    controllers.current.delete(key)
    update((current) => current.filter((item) => item.key !== key))
    setLimitError(null)

    if (entry.attachment !== null) {
      onChanged()
    }
  }

  return {
    add,
    // The attachments that are uploaded, as of now.
    attachments: (): Attachment[] =>
      entriesReference.current.flatMap((entry) =>
        entry.attachment === null ? [] : [entry.attachment]
      ),
    entries,
    isUploading: entries.some(
      (entry) => entry.attachment === null && entry.error === null
    ),
    limitError,
    remove
  }
}
