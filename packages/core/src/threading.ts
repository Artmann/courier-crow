export interface ThreadingHeaders {
  inReplyTo: string | null
  messageId: string | null
  references: readonly string[]
}

export function displaySubject(subject: string | null): string {
  if (subject === null || subject.trim() === '') {
    return '(no subject)'
  }

  return subject
}

export function threadCandidates(headers: ThreadingHeaders): readonly string[] {
  const newestFirst = [...headers.references].reverse()
  const candidates =
    headers.inReplyTo === null
      ? newestFirst
      : [headers.inReplyTo, ...newestFirst]

  return [...new Set(candidates)]
}
