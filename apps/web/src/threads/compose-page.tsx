import { useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import invariant from 'tiny-invariant'

import { useMe } from '../api/queries'
import type { OutgoingMessage } from '../api/types'
import { mailboxPath, threadPath } from '../paths'
import { ComposeForm } from './compose-form'
import { BackLink, sentNotice, type ThreadLocationState } from './thread-view'
import { readUnsaved, useUnsaved } from './unsaved-drafts'

// Writing a new message, as its own screen: full screen on a phone, the third
// pane from md up.
export function ComposePage() {
  const { address } = useParams()
  const me = useMe()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [conflict, setConflict] = useState<string | null>(null)

  invariant(address, 'The route always has an address.')
  invariant(me.data, 'The shell only renders routes once /api/me has loaded.')

  const currentAddress = address
  const recoveryKey = `compose:${address}`

  // What was typed here when the last save failed. It opens the form again, and
  // is kept until it is saved or sent. The notice goes with it.
  const [recovered] = useState(() => readUnsaved(recoveryKey))
  const stillUnsaved = useUnsaved(recoveryKey)
  const active = me.data.mailboxes
    .filter((mailbox) => mailbox.state === 'active')
    .map((mailbox) => mailbox.address)
  const recoveredFrom =
    recovered !== undefined && active.includes(recovered.from)
      ? recovered.from
      : undefined

  function handleSent(result: OutgoingMessage) {
    const state: ThreadLocationState =
      result.state === 'failed'
        ? result.message === null
          ? {}
          : { failureNotice: { id: result.id, message: result.message } }
        : { notice: sentNotice }

    // From may be another mailbox than the one in the address bar. The
    // thread is in the mailbox it was sent from.
    void queryClient.invalidateQueries({ queryKey: ['threads'] })
    void navigate(threadPath(result.from.address, result.threadId), { state })
  }

  function backToList() {
    void queryClient.invalidateQueries({ queryKey: ['threads'] })
    void navigate(mailboxPath(currentAddress))
  }

  return (
    <div className="flex min-h-full flex-col bg-background">
      <div className="border-b border-border bg-surface md:hidden">
        <BackLink address={address} />
      </div>

      <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 p-4">
        <h1 className="text-xl font-semibold">New message</h1>

        {conflict !== null ? (
          <p className="text-sm" role="alert">
            {conflict}
          </p>
        ) : active.length === 0 ? (
          <p className="text-sm" role="alert">
            All of your mailboxes are archived, so you cannot send mail. Add a
            mailbox back to mail.config.ts and deploy.
          </p>
        ) : (
          <div className="flex flex-col gap-3 rounded-lg border border-border bg-surface p-4">
            {recovered === undefined || stillUnsaved === undefined ? null : (
              <p className="text-sm text-red-700 dark:text-red-300" role="alert">
                Your last changes could not be saved. {recovered.message}
              </p>
            )}

            <ComposeForm
              draftId={recovered?.isConflict === true ? null : (recovered?.draftId ?? null)}
              from={recoveredFrom ?? (active.includes(address) ? address : (active[0] ?? address))}
              isRecovered={recovered !== undefined}
              initialValues={{
                cc: recovered?.cc ?? [],
                subject: recovered?.subject ?? '',
                text: recovered?.text ?? '',
                to: recovered?.to ?? []
              }}
              isFromFixed={false}
              mailboxes={active}
              onClose={backToList}
              onConflict={setConflict}
              onDiscarded={backToList}
              onSent={handleSent}
              recoveryKey={recoveryKey}
              replyToMessageId={recovered?.replyToMessageId}
            />
          </div>
        )}
      </div>
    </div>
  )
}
