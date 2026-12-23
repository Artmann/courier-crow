import { emailPattern } from '@couriercrow/core/mail-rules'
import { useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router'
import invariant from 'tiny-invariant'

import { useMe } from '../api/queries'
import type { OutgoingMessage } from '../api/types'
import { useInbox } from '../mailboxes/use-inbox'
import { threadPath } from '../paths'
import { ComposeForm } from './compose-form'
import { ArchivedUnsavedText } from './archived-unsaved-text'
import { BackLink, sentNotice, type ThreadLocationState } from './thread-view'
import { forgetUnsaved, readUnsaved, useUnsaved } from './unsaved-drafts'

// Writing a new message: full screen on a phone, beside the list from md up.
export function ComposePage() {
  const { address } = useParams()
  const [searchParameters] = useSearchParams()
  const me = useMe()
  const { listLink } = useInbox()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [conflict, setConflict] = useState<string | null>(null)

  invariant(address, 'The route always has an address.')
  invariant(me.data, 'The shell only renders routes once /api/me has loaded.')

  const recoveryKey = `compose:${address}`

  // A link can open compose with ?to=<address>. Only a valid
  // address is taken, once, when the page opens.
  const [toFromLink] = useState(() => {
    const value = searchParameters.get('to')?.trim() ?? ''

    return emailPattern.test(value) ? value : null
  })

  // What was typed here when the last save failed. It opens the form again, and
  // is kept until it is saved or sent. The notice goes with it.
  const [recovered] = useState(() => readUnsaved(recoveryKey))
  const stillUnsaved = useUnsaved(recoveryKey)
  const active = me.data.mailboxes
    .filter((mailbox) => mailbox.state === 'active')
    .map((mailbox) => mailbox.address)
  // Text whose mailbox is still active opens in the form. Text of a mailbox
  // that is archived now is shown read-only until it is discarded; that is
  // decided once, so a form that is open stays open.
  const [isRecoveredArchived] = useState(
    () => recovered !== undefined && !active.includes(recovered.from)
  )
  const usable = isRecoveredArchived ? undefined : recovered
  const archivedText = isRecoveredArchived ? stillUnsaved : undefined

  function handleSent(result: OutgoingMessage) {
    const state: ThreadLocationState =
      result.state === 'failed'
        ? result.notice === null
          ? {}
          : { failureNotice: { id: result.id, message: result.notice } }
        : { notice: sentNotice }

    // From may be another mailbox than the one in the address bar. The
    // thread is in the mailbox it was sent from.
    void queryClient.invalidateQueries({ queryKey: ['threads'] })
    void navigate(threadPath(result.from.address, result.threadId), { state })
  }

  function backToList() {
    void queryClient.invalidateQueries({ queryKey: ['threads'] })
    void navigate(listLink)
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-12 shrink-0 items-center pr-2 pl-1 md:h-11 md:pl-4">
        <BackLink />

        <h1 className="text-muted-foreground">New message</h1>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-4 pb-10 [scrollbar-width:thin] md:px-10 md:pt-6 md:pb-14">
        <div className="mx-auto flex max-w-170 flex-col gap-4">
          {conflict !== null ? (
            <p className="text-sm" role="alert">
              {conflict}
            </p>
          ) : archivedText !== undefined ? (
            <ArchivedUnsavedText
              draft={archivedText}
              onDiscard={() => {
                forgetUnsaved(recoveryKey)
              }}
            />
          ) : active.length === 0 ? (
            <p className="text-sm" role="alert">
              All of your mailboxes are archived, so you cannot send mail. Add a
              mailbox back to mail.config.ts and deploy.
            </p>
          ) : (
            <div className="flex flex-col gap-3">
              {usable === undefined || stillUnsaved === undefined ? null : (
                <p className="text-sm text-red-700 dark:text-red-300" role="alert">
                  Your last changes could not be saved. {usable.message}
                </p>
              )}

              <ComposeForm
                draftId={usable?.isConflict === true ? null : (usable?.draftId ?? null)}
                from={usable?.from ?? (active.includes(address) ? address : (active[0] ?? address))}
                isRecovered={usable !== undefined}
                initialValues={{
                  cc: usable?.cc ?? [],
                  subject: usable?.subject ?? '',
                  text: usable?.text ?? '',
                  to: usable?.to ?? (toFromLink === null ? [] : [toFromLink])
                }}
                isFromFixed={false}
                mailboxes={active}
                onClose={backToList}
                onConflict={setConflict}
                onDiscarded={backToList}
                onSent={handleSent}
                recoveryKey={recoveryKey}
                replyToMessageId={usable?.replyToMessageId}
              />
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
