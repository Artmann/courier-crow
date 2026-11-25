import {
  characterCount,
  outreachLimits,
  outreachMessages,
  snippetTooLongMessage
} from '@couriercrow/core/mail-rules'
import { Button, Dialog, Input, Skeleton, Textarea } from '@couriercrow/ui'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useCallback, useId, useState } from 'react'
import { useForm } from 'react-hook-form'

import { createSnippet, deleteSnippet, updateSnippet } from '../api/actions'
import { useSnippets } from '../api/queries'
import type { MailboxSummary, Snippet, SnippetBody } from '../api/types'
import { LoadMore } from '../mailboxes/thread-list'
import { BackLink } from '../threads/thread-view'

// The saved snippets of a mailbox: listed by name, added, changed and deleted
// here, inserted in compose. An archived mailbox shows them without changes.
export function SnippetsPage({ mailbox }: { mailbox: MailboxSummary }) {
  const address = mailbox.address
  const isArchived = mailbox.state === 'archived'
  const queryClient = useQueryClient()
  const snippets = useSnippets(address)
  const { fetchNextPage } = snippets
  const loadMore = useCallback(() => {
    void fetchNextPage()
  }, [fetchNextPage])
  const [editing, setEditing] = useState<string | null>(null)
  const [deleting, setDeleting] = useState<Snippet | null>(null)

  const refresh = () => queryClient.invalidateQueries({ queryKey: ['snippets', address] })

  const remove = useMutation({
    mutationFn: (snippet: Snippet) => deleteSnippet(address, snippet.id),
    onSuccess: refresh
  })

  const rows = snippets.data?.pages.flatMap((page) => page.snippets) ?? []

  return (
    <div className="flex min-h-full flex-col bg-background">
      <div className="border-b border-border bg-surface md:hidden">
        <BackLink address={address} />
      </div>

      <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 p-4 md:p-6">
        <div className="flex flex-col gap-1">
          <h1 className="text-xl font-semibold">Snippets</h1>

          <p className="text-sm text-muted-foreground">
            Saved text for mail from {address}, shared by everyone with access to
            it. In a mail, type / at the start of a line or use the Snippets
            button to insert one. {'{{firstName}}'}, {'{{name}}'} and{' '}
            {'{{myName}}'} are filled in when you insert it.
          </p>
        </div>

        {isArchived ? (
          <p className="text-sm" role="note">
            {address} is archived. Its snippets can be read but not changed.
          </p>
        ) : editing === 'new' ? (
          <SnippetForm
            address={address}
            onDone={() => {
              setEditing(null)
            }}
          />
        ) : (
          <div>
            <Button
              onClick={() => {
                setEditing('new')
              }}
            >
              Add snippet
            </Button>
          </div>
        )}

        {remove.isError ? (
          <p className="text-sm text-red-700 dark:text-red-300" role="alert">
            {remove.error.message}
          </p>
        ) : null}

        {snippets.isPending ? (
          <div aria-busy="true" aria-label="Loading the snippets" className="flex flex-col gap-3" role="status">
            <Skeleton className="h-4 w-1/2" />
            <Skeleton className="h-4 w-2/3" />
          </div>
        ) : null}

        {snippets.isError ? (
          <div className="flex flex-col items-start gap-3" role="alert">
            <p className="text-sm">{snippets.error.message}</p>

            <Button
              onClick={() => {
                void snippets.refetch()
              }}
              variant="outline"
            >
              Try again
            </Button>
          </div>
        ) : null}

        {snippets.isSuccess && rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">This mailbox has no snippets yet.</p>
        ) : null}

        {rows.length > 0 ? (
          <ul aria-label="Snippets" className="flex flex-col gap-3">
            {rows.map((snippet) => (
              <li
                className="flex flex-col gap-3 rounded-lg border border-border bg-surface p-4"
                key={snippet.id}
              >
                {editing === snippet.id ? (
                  <SnippetForm
                    address={address}
                    onDone={() => {
                      setEditing(null)
                    }}
                    snippet={snippet}
                  />
                ) : (
                  <>
                    <h2 className="text-sm font-semibold wrap-anywhere">{snippet.name}</h2>

                    <p className="line-clamp-4 text-sm whitespace-pre-wrap wrap-anywhere text-muted-foreground">
                      {snippet.text}
                    </p>

                    {isArchived ? null : (
                      <div className="flex flex-wrap gap-2">
                        <Button
                          aria-label={`Edit ${snippet.name}`}
                          onClick={() => {
                            setEditing(snippet.id)
                          }}
                          variant="outline"
                        >
                          Edit
                        </Button>

                        <Button
                          aria-label={`Delete ${snippet.name}`}
                          onClick={() => {
                            setDeleting(snippet)
                          }}
                          variant="outline"
                        >
                          Delete
                        </Button>
                      </div>
                    )}
                  </>
                )}
              </li>
            ))}
          </ul>
        ) : null}

        {snippets.hasNextPage ? (
          <LoadMore isLoading={snippets.isFetchingNextPage} onLoad={loadMore} />
        ) : null}
      </div>

      <Dialog
        description="It is deleted for everyone with access to this mailbox."
        onClose={() => {
          setDeleting(null)
        }}
        open={deleting !== null}
        title={`Delete the snippet “${deleting?.name ?? ''}”?`}
      >
        <Button
          onClick={() => {
            setDeleting(null)
          }}
          variant="outline"
        >
          Cancel
        </Button>

        <Button
          onClick={() => {
            if (deleting !== null) {
              remove.mutate(deleting)
            }

            setDeleting(null)
          }}
        >
          Delete
        </Button>
      </Dialog>
    </div>
  )
}

// Adds a snippet, or changes the one it is given. The limits are checked here
// first with the API's own messages; the API checks them again.
function SnippetForm({
  address,
  onDone,
  snippet
}: {
  address: string
  onDone: () => void
  snippet?: Snippet
}) {
  const queryClient = useQueryClient()
  const id = useId()
  const form = useForm<SnippetBody>({
    defaultValues: { name: snippet?.name ?? '', text: snippet?.text ?? '' }
  })
  const save = useMutation({
    mutationFn: (body: SnippetBody) =>
      snippet === undefined
        ? createSnippet(address, body)
        : updateSnippet(address, snippet.id, { ...body, updatedAt: snippet.updatedAt }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['snippets', address] })
      onDone()
    }
  })
  const nameError = form.formState.errors.name?.message
  const textError = form.formState.errors.text?.message

  return (
    <form
      aria-label={snippet === undefined ? 'New snippet' : `Edit ${snippet.name}`}
      className="flex flex-col gap-3"
      noValidate
      onSubmit={(event) => {
        void form.handleSubmit((values) => {
          save.mutate({ name: values.name.trim(), text: values.text })
        })(event)
      }}
    >
      <div className="flex flex-col gap-1">
        <label className="text-sm font-medium" htmlFor={`${id}-name`}>
          Name
        </label>

        <Input
          aria-describedby={nameError === undefined ? undefined : `${id}-name-error`}
          aria-invalid={nameError !== undefined}
          autoFocus
          id={`${id}-name`}
          {...form.register('name', {
            validate: (value) =>
              value.trim() === ''
                ? outreachMessages.snippetNameMissing
                : characterCount(value.trim()) > outreachLimits.snippetNameLength
                  ? outreachMessages.snippetNameTooLong
                  : true
          })}
        />

        {nameError === undefined ? null : (
          <p className="text-sm text-red-700 dark:text-red-300" id={`${id}-name-error`}>
            {nameError}
          </p>
        )}
      </div>

      <div className="flex flex-col gap-1">
        <label className="text-sm font-medium" htmlFor={`${id}-text`}>
          Text
        </label>

        <Textarea
          aria-describedby={textError === undefined ? undefined : `${id}-text-error`}
          aria-invalid={textError !== undefined}
          className="min-h-40"
          id={`${id}-text`}
          {...form.register('text', {
            validate: (value) =>
              characterCount(value) > outreachLimits.snippetTextLength
                ? snippetTooLongMessage(characterCount(value))
                : true
          })}
        />

        {textError === undefined ? null : (
          <p className="text-sm text-red-700 dark:text-red-300" id={`${id}-text-error`}>
            {textError}
          </p>
        )}
      </div>

      {save.isError ? (
        <p className="text-sm text-red-700 dark:text-red-300" role="alert">
          {save.error.message}
        </p>
      ) : null}

      <div className="flex flex-wrap gap-2">
        <Button disabled={save.isPending} type="submit">
          {save.isPending ? 'Saving…' : 'Save'}
        </Button>

        <Button disabled={save.isPending} onClick={onDone} variant="outline">
          Cancel
        </Button>
      </div>
    </form>
  )
}
