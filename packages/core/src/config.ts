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

export function validateMailConfig(
  input: unknown
): Effect.Effect<MailConfig, ConfigError> {
  return Schema.decodeUnknownEffect(mailConfigSchema)(input, {
    errors: 'all'
  }).pipe(
    Effect.mapError(
      (error) =>
        new ConfigError({
          message: formatIssues(error.issue)
            .issues.map((issue) => {
              const path = (issue.path ?? []).map(String).join('.')
              const place = path === '' ? '' : ` at "${path}"`

              return `The mail config has a problem${place}: ${issue.message}. Fix that entry and try again.`
            })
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
