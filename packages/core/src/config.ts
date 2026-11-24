import { Effect, Schema, SchemaIssue } from 'effect'

import { DomainName, EmailAddress } from './addresses'
import { ConfigError } from './errors'

const mailboxNamePattern = /^[a-z0-9._-]+$/

const mailConfigSchema = Schema.Struct({
  app: Schema.Struct({ hostname: DomainName }),
  domains: Schema.Record(
    DomainName,
    Schema.Struct({
      mailboxes: Schema.Record(
        Schema.String,
        Schema.Struct({ people: Schema.Array(Schema.String) })
      )
    })
  ),
  people: Schema.Record(
    Schema.String,
    Schema.Struct({ email: EmailAddress, name: Schema.String })
  )
})

export type MailConfig = typeof mailConfigSchema.Type
export type MailConfigInput = typeof mailConfigSchema.Encoded

const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1()

export function defineMail(config: MailConfigInput): MailConfigInput {
  return config
}

type PathSegment = PropertyKey | { readonly key: PropertyKey }

// A path as the person would write it: names that are not plain words are
// quoted, so a dotted domain name cannot be read as two steps.
function formatPath(path: readonly PropertyKey[]): string {
  return path
    .map((segment, index) => {
      const text = String(segment)

      if (typeof segment === 'number') {
        return `[${text}]`
      }

      const word = /^[A-Za-z_$][\w$]*$/.test(text) ? text : `"${text}"`

      return index === 0 ? word : `.${word}`
    })
    .join('')
}

const exampleMailbox = "{ people: ['chris'] }"

// Says which entry is wrong and what to write instead.
function describeIssue(path: readonly PropertyKey[], message: string): string {
  const [first, second, third] = path
  const isMissing = message === 'Missing key'

  if (message === 'Expected no excess property') {
    // A domain key that is not a domain name: the record does not take it.
    if (first === 'domains' && path.length === 2) {
      return `${formatPath(path)} is not a domain name. Write the domain in lower case, for example 'acme.dev'.`
    }

    return `${formatPath(path)} is not a setting of mail.config.ts. Remove it or check the spelling.`
  }

  switch (first) {
    case 'app':
      if (second === 'hostname' && !isMissing) {
        return "app.hostname must be a host name in lower case, for example 'mail.acme.dev'."
      }

      return isMissing && path.length === 1
        ? "app is missing. Say where the web app lives, for example app: { hostname: 'mail.acme.dev' }."
        : "app needs a hostname, for example app: { hostname: 'mail.acme.dev' }."

    case 'domains':
      if (path.length === 1) {
        return isMissing
          ? `domains is missing. Add your domains, for example domains: { 'acme.dev': { mailboxes: { hello: ${exampleMailbox} } } }, or domains: {} for none.`
          : `domains must list your domains, for example domains: { 'acme.dev': { mailboxes: { hello: ${exampleMailbox} } } }.`
      }

      if (path.length <= 3) {
        return `${formatPath(path.slice(0, 2))} needs a mailboxes list, for example { mailboxes: { hello: ${exampleMailbox} } }.`
      }

      return `${formatPath(path.slice(0, 4))} needs a people list, for example ${exampleMailbox}.`

    case 'people':
      if (path.length === 1) {
        return isMissing
          ? "people is missing. Add yourself, for example people: { chris: { email: 'chris@example.com', name: 'Chris' } }."
          : "people must list the people who sign in, for example people: { chris: { email: 'chris@example.com', name: 'Chris' } }."
      }

      if (third === 'email' && !isMissing) {
        return `${formatPath(path.slice(0, 3))} must be an email address, for example 'chris@example.com'.`
      }

      return `${formatPath(path.slice(0, 2))} needs an email and a name.`

    default:
      return path.length === 0
        ? 'mail.config.ts must export an object with app, domains and people.'
        : `${formatPath(path)} has a problem: ${message}. Fix that entry and try again.`
  }
}

export function validateMailConfig(
  input: unknown
): Effect.Effect<MailConfig, ConfigError> {
  // Excess properties are errors: a record drops a key that is not a domain
  // name, so a mistyped domain would otherwise vanish without a word.
  return Schema.decodeUnknownEffect(mailConfigSchema)(input, {
    errors: 'all',
    onExcessProperty: 'error'
  }).pipe(
    Effect.mapError(
      (error) =>
        new ConfigError({
          message: formatIssues(error.issue)
            .issues.map((issue) =>
              describeIssue(
                (issue.path ?? []).map((segment: PathSegment) =>
                  typeof segment === 'object' ? segment.key : segment
                ),
                issue.message
              )
            )
            .join('\n')
        })
    ),
    Effect.flatMap((config) => {
      const problem = findProblem(config)

      return problem === undefined
        ? Effect.succeed(config)
        : Effect.fail(new ConfigError({ message: problem }))
    })
  )
}

function findProblem(config: MailConfig): string | undefined {
  // The Access policy allows exactly these people, and an allow policy with
  // nobody in it is not valid. Domains and mailboxes may be empty: that
  // removes everything.
  if (Object.keys(config.people).length === 0) {
    return 'mail.config.ts needs at least one person under people. Add yourself.'
  }

  for (const [domain, { mailboxes }] of Object.entries(config.domains)) {
    for (const [name, mailbox] of Object.entries(mailboxes)) {
      if (!mailboxNamePattern.test(name)) {
        return `Mailbox name "${name}" on ${domain} is not valid. Use lower-case letters, digits, dots, dashes or underscores.`
      }

      const seen = new Set<string>()

      for (const person of mailbox.people) {
        if (!Object.hasOwn(config.people, person)) {
          return `Mailbox ${name}@${domain} lists "${person}", but there is no person named "${person}" under people. Add them or remove the name.`
        }

        if (seen.has(person)) {
          return `Mailbox ${name}@${domain} lists "${person}" twice. Remove the duplicate.`
        }

        seen.add(person)
      }
    }
  }

  const owners = new Map<string, string>()

  for (const [key, person] of Object.entries(config.people)) {
    const owner = owners.get(person.email)

    if (owner !== undefined) {
      return `People "${owner}" and "${key}" both use ${person.email}. Give each person their own email.`
    }

    owners.set(person.email, key)
  }

  return undefined
}
