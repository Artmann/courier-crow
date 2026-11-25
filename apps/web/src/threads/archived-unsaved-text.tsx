import { Button } from '@couriercrow/ui'
import { useId } from 'react'

import type { UnsavedDraft } from './unsaved-drafts'

type ArchivedUnsavedTextProps = {
  draft: UnsavedDraft
  onDiscard: () => void
}

// Text that could not be saved, from a mailbox that is archived now. It
// cannot be sent or saved again, so it is shown read-only to be copied.
export function ArchivedUnsavedText({
  draft,
  onDiscard
}: ArchivedUnsavedTextProps) {
  const titleId = useId()

  return (
    <section
      aria-labelledby={titleId}
      className="flex flex-col items-start gap-2 rounded-md border border-border bg-surface px-3 py-3 text-sm"
    >
      <h2 className="font-semibold" id={titleId}>
        Unsaved text
      </h2>

      <p className="text-muted-foreground">
        {draft.from} is archived, so this text cannot be sent. Copy what you
        need, then discard it.
      </p>

      <dl className="flex w-full flex-col gap-1">
        {draft.to.length > 0 ? (
          <div className="flex gap-2">
            <dt className="w-16 shrink-0 text-muted-foreground">To</dt>
            <dd className="min-w-0 break-words">{draft.to.join(', ')}</dd>
          </div>
        ) : null}

        {draft.subject === '' ? null : (
          <div className="flex gap-2">
            <dt className="w-16 shrink-0 text-muted-foreground">Subject</dt>
            <dd className="min-w-0 break-words">{draft.subject}</dd>
          </div>
        )}
      </dl>

      <p className="w-full rounded-md bg-muted px-3 py-2 break-words whitespace-pre-wrap select-text">
        {draft.text === '' ? 'There is no text.' : draft.text}
      </p>

      <Button onClick={onDiscard} variant="outline">
        Discard
      </Button>
    </section>
  )
}
