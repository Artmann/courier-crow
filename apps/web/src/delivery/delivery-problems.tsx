import type { DeliveryProblem, DeliveryProblemKind } from '../api/types'

export function deliveryProblemText({ isPermanent, kind, recipient }: DeliveryProblem): string {
  switch (kind) {
    case 'blocked':
      return `Not delivered to ${recipient}. Cloudflare blocks mail to this address because earlier mail to it bounced or was marked as spam.`
    case 'bounced':
      return isPermanent
        ? `Not delivered to ${recipient}. The address may not exist or its server refused the mail.`
        : `Not delivered to ${recipient}. Its server did not take the mail after several tries.`
    case 'complained':
      return `${recipient} marked this message as spam. Cloudflare now blocks mail to this address.`
    case 'failed':
      return `Not delivered to ${recipient}. Cloudflare could not deliver the mail.`
  }
}

// What became of a message that was sent.
export function sentLabel(
  kinds: readonly DeliveryProblemKind[]
): 'Marked as spam' | 'Not delivered' | 'Sent' {
  if (kinds.length === 0) {
    return 'Sent'
  }

  return kinds.every((kind) => kind === 'complained') ? 'Marked as spam' : 'Not delivered'
}

export function DeliveryProblems({ problems }: { problems: readonly DeliveryProblem[] }) {
  if (problems.length === 0) {
    return null
  }

  return (
    <div
      className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm wrap-anywhere text-amber-950 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100"
      role="note"
    >
      <ul className="flex flex-col gap-2">
        {problems.map((problem) => (
          <li key={problem.recipient}>
            {deliveryProblemText(problem)}
            {problem.detail === null ? null : (
              <span className="mt-0.5 block text-xs opacity-80">{problem.detail}</span>
            )}
          </li>
        ))}
      </ul>
    </div>
  )
}
