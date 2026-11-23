import { useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import invariant from 'tiny-invariant'

import { useMe } from '../api/queries'
import type { OutgoingMessage } from '../api/types'
import { mailboxPath, threadPath } from '../paths'
import { ComposeForm } from './compose-form'
import { BackLink, type ThreadLocationState } from './thread-view'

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
  const active = me.data.mailboxes
    .filter((mailbox) => mailbox.state === 'active')
    .map((mailbox) => mailbox.address)

  function handleSent(result: OutgoingMessage) {
    const state: ThreadLocationState =
      result.state === 'failed'
        ? result.message === null
          ? {}
          : { failureNotice: { id: result.id, message: result.message } }
        : { notice: 'Sent.' }

    void queryClient.invalidateQueries({ queryKey: ['threads'] })
    void navigate(threadPath(currentAddress,result.threadId), { state })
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
          <div className="rounded-lg border border-border bg-surface p-4">
            <ComposeForm
              from={active.includes(address) ? address : (active[0] ?? address)}
              initialValues={{ cc: [], subject: '', text: '', to: [] }}
              isFromFixed={false}
              mailboxes={active}
              onClose={() => {
                void queryClient.invalidateQueries({ queryKey: ['threads'] })
                void navigate(mailboxPath(address))
              }}
              onConflict={setConflict}
              onSent={handleSent}
            />
          </div>
        )}
      </div>
    </div>
  )
}
