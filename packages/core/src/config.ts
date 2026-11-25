import { Effect, Schema, SchemaIssue } from 'effect'

import {
  DomainName,
  domainNameTooLongMessage,
  EmailAddress,
  isDomainNameTooLong
} from './addresses'
import { accentColorProblem, defaultAppName, maxBrandNameLength } from './branding'
import { ConfigError } from './errors'

const appNamePattern = /^[a-z0-9-]+$/
const mailboxNamePattern = /^[a-z0-9._-]+$/

// Names that would reach an object's prototype when used as a key.
const reservedKeys = new Set(['__proto__', 'constructor', 'prototype'])

// The API refuses a longer app name in a change list too.
const maxAppNameLength = 100
const maxPersonNameLength = 100
// The keys of people, like app names.
const maxKeyLength = 100
// RFC 5321: a local part is at most 64 characters, an address at most 254.
const maxLocalPartLength = 64
const maxAddressLength = 254

// Checked here, so building the address later never fails.
function addressTooLong(localPart: string, domain: string): string | undefined {
  const address = `${localPart}@${domain}`

  return address.length > maxAddressLength
    ? `The address ${address} is longer than ${maxAddressLength} characters. Use a shorter name or domain.`
    : undefined
}

// Control characters, and the line and paragraph separators.
const lineBreakPattern = /[\p{Cc}\p{Zl}\p{Zp}]/u

// A local part (or an app name) starts and ends with a letter or digit and
// has no two dots in a row, so the address it makes is a real one.
function isWellFormed(name: string): boolean {
  return /^[a-z0-9]/.test(name) && /[a-z0-9]$/.test(name) && !name.includes('..')
}

const badEnds = 'Start and end it with a letter or digit, and do not put two dots in a row.'

const mailConfigSchema = Schema.Struct({
  app: Schema.Struct({
    // The authserv-id of the Authentication-Results header Cloudflare's
    // receiving servers add. SPF, DKIM and DMARC are read only from that
    // header; without it every message shows "Not checked".
    authenticationHost: Schema.optionalKey(DomainName),
    // The name and accent colour of the web app. Courier Crow and its own
    // accent when left out.
    branding: Schema.optionalKey(
      Schema.Struct({
        accentColor: Schema.optionalKey(Schema.String),
        name: Schema.optionalKey(Schema.String)
      })
    ),
    hostname: DomainName
  }),
  // Apps that send transactional mail through the deployment. The key is the
  // app's name; senders are local parts on its domain; viewers are keys of
  // people.
  apps: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        domain: DomainName,
        senders: Schema.Array(Schema.String),
        // Series the app may enrol people in: sent from one of its senders,
        // with the postal address in the footer of every mail.
        series: Schema.optionalKey(
          Schema.Struct({ from: Schema.String, postalAddress: Schema.String })
        ),
        viewers: Schema.Array(Schema.String)
      })
    )
  ),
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
  ),
  // The provider series go through. Cloudflare's sending is for
  // transactional mail only.
  series: Schema.optionalKey(Schema.Struct({ provider: Schema.Literal('resend') }))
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

const exampleApp =
  "{ domain: 'acme.dev', senders: ['no-reply'], viewers: ['chris'] }"
const exampleMailbox = "{ people: ['chris'] }"
const exampleSeries = "{ from: 'hello', postalAddress: 'Acme, 1 Main St, Dublin' }"

const maxPostalAddressLength = 300

export const seriesProviderMessage =
  "Series need a mail provider that allows them. Add series: { provider: 'resend' } to mail.config.ts, deploy, and run bunx couriercrow set-secret RESEND_API_KEY."

export function postalAddressMessage(app: string): string {
  return `Series for ${app} need a postalAddress. It is shown in the footer of every mail.`
}

function domainNameTooLong(path: readonly PropertyKey[]): string {
  return `${formatPath(path)} is too long for a domain name. Each part between dots can have at most 63 characters, and the whole name at most 253.`
}

// Says which entry is wrong and what to write instead.
function describeIssue(path: readonly PropertyKey[], message: string): string {
  const [first, second, third] = path
  const isMissing = message === 'Missing key'

  if (message === domainNameTooLongMessage) {
    return domainNameTooLong(path)
  }

  if (message === 'Expected no excess property') {
    // A domain key that is not a domain name: the record does not take it.
    if (first === 'domains' && path.length === 2 && isDomainNameTooLong(String(second))) {
      return domainNameTooLong(path)
    }

    if (first === 'domains' && path.length === 2) {
      return `${formatPath(path)} is not a domain name. Write the domain in lower case, for example 'acme.dev'.`
    }

    return `${formatPath(path)} is not a setting of mail.config.ts. Remove it or check the spelling.`
  }

  switch (first) {
    case 'apps':
      if (path.length === 1) {
        return `apps must list your apps, for example apps: { shop: ${exampleApp} }.`
      }

      if (third === 'domain' && !isMissing) {
        return `${formatPath(path.slice(0, 3))} must be a domain name in lower case, for example 'acme.dev'.`
      }

      if (third === 'series') {
        if (path[3] === 'postalAddress' && isMissing) {
          return postalAddressMessage(String(second))
        }

        return `${formatPath(path.slice(0, 3))} needs a from and a postalAddress, for example ${exampleSeries}.`
      }

      return `${formatPath(path.slice(0, 2))} needs a domain, senders and viewers, for example ${exampleApp}.`

    case 'app':
      if (second === 'hostname' && !isMissing) {
        return "app.hostname must be a host name in lower case, for example 'mail.acme.dev'."
      }

      if (second === 'authenticationHost') {
        return "app.authenticationHost must be a host name in lower case, for example 'mx.example.net'."
      }

      if (second === 'branding') {
        return "app.branding takes a name and an accentColor, for example branding: { accentColor: '#2563eb', name: 'Acme Mail' }."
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

    case 'series':
      return "series.provider must be 'resend', the only provider Courier Crow supports for now."

    default:
      return path.length === 0
        ? 'mail.config.ts must export an object with app, domains and people.'
        : `${formatPath(path)} has a problem: ${message}. Fix that entry and try again.`
  }
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null
}

// An object written as a literal with a `__proto__:` key gets that value as
// its prototype instead of the key, and the entry would vanish while
// decoding. So every record of the config, and the series settings, must
// have the plain prototype, or none.
function hasOddPrototype(value: unknown): boolean {
  if (!isObject(value)) {
    return false
  }

  const prototype: unknown = Object.getPrototypeOf(value)

  return prototype !== Object.prototype && prototype !== null
}

function findOddPrototype(input: unknown): boolean {
  if (!isObject(input)) {
    return false
  }

  const read = (value: unknown, key: string): unknown =>
    isObject(value) && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined
  const valuesOf = (value: unknown): unknown[] =>
    isObject(value) && !Array.isArray(value) ? Object.values(value) : []

  const domains = read(input, 'domains')
  const apps = read(input, 'apps')
  const candidates = [
    read(input, 'people'),
    domains,
    ...valuesOf(domains).map((domain) => read(domain, 'mailboxes')),
    apps,
    ...valuesOf(apps).map((app) => read(app, 'series')),
    read(input, 'series')
  ]

  return candidates.some(hasOddPrototype)
}

const protoKeyMessage =
  '"__proto__" cannot be used as a name in mail.config.ts. Choose another name.'

export function validateMailConfig(
  input: unknown
): Effect.Effect<MailConfig, ConfigError> {
  if (findOddPrototype(input)) {
    return Effect.fail(new ConfigError({ message: protoKeyMessage }))
  }

  // Excess properties are errors: a record drops a key that is not a domain
  // name, so a mistyped domain would otherwise vanish without a word.
  return Schema.decodeUnknownEffect(mailConfigSchema)(input, {
    errors: 'all',
    onExcessProperty: 'error'
  }).pipe(
    Effect.mapError(
      (error) =>
        new ConfigError({
          // Several issues of one entry describe as the same line; it is
          // said once.
          message: [
            ...new Set(
              formatIssues(error.issue).issues.map((issue) =>
                describeIssue(
                  (issue.path ?? []).map((segment: PathSegment) =>
                    typeof segment === 'object' ? segment.key : segment
                  ),
                  issue.message
                )
              )
            )
          ].join('\n')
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

function findBrandingProblem(branding: MailConfig['app']['branding']): string | undefined {
  const name = branding?.name
  const accentColor = branding?.accentColor

  if (name !== undefined) {
    if (name.trim() === '') {
      return `app.branding.name is empty. Give the app a name, or leave it out to use ${defaultAppName}.`
    }

    if (lineBreakPattern.test(name)) {
      return 'app.branding.name must fit on one line.'
    }

    if ([...name].length > maxBrandNameLength) {
      return `app.branding.name is longer than ${maxBrandNameLength} characters. Shorten it.`
    }
  }

  switch (accentColor === undefined ? undefined : accentColorProblem(accentColor)) {
    case 'dark':
      return `app.branding.accentColor "${accentColor}" is hard to read on a dark background. Pick a lighter colour.`
    case 'light':
      return `app.branding.accentColor "${accentColor}" is hard to read on a light background. Pick a darker colour.`
    case 'notAColour':
      return `app.branding.accentColor "${accentColor}" is not a hex colour. Write it like "#2563eb".`
    case undefined:
      return undefined
  }
}

function findProblem(config: MailConfig): string | undefined {
  // A key that names a property of every object is refused before anything
  // looks a name up.
  const keys = [
    ...Object.keys(config.people),
    ...Object.values(config.domains).flatMap(({ mailboxes }) =>
      Object.keys(mailboxes)
    ),
    ...Object.keys(config.apps ?? {})
  ]
  const reserved = keys.find((key) => reservedKeys.has(key))

  if (reserved !== undefined) {
    return `"${reserved}" cannot be used as a name in mail.config.ts. Choose another name.`
  }

  // The Access policy allows exactly these people, and an allow policy with
  // nobody in it is not valid. Domains and mailboxes may be empty: that
  // removes everything.
  if (Object.keys(config.people).length === 0) {
    return 'mail.config.ts needs at least one person under people. Add yourself.'
  }

  // The app's hostname gets an Access application and a Worker route; mail
  // for a domain goes to its apex.
  if (Object.hasOwn(config.domains, config.app.hostname)) {
    return `app.hostname cannot be the same as a mail domain (${config.app.hostname}). Use a subdomain such as mail.${config.app.hostname}.`
  }

  const brandingProblem = findBrandingProblem(config.app.branding)

  if (brandingProblem !== undefined) {
    return brandingProblem
  }

  // The name is the sender name on mail, a header of one line.
  for (const [key, person] of Object.entries(config.people)) {
    if (key.length > maxKeyLength) {
      return `The name "${key}" under people is longer than ${maxKeyLength} characters. Shorten it.`
    }

    if (person.name.trim() === '') {
      return `Person "${key}" needs a name, for example name: 'Chris'.`
    }

    if (lineBreakPattern.test(person.name)) {
      return `The name of person "${key}" must fit on one line.`
    }

    if ([...person.name].length > maxPersonNameLength) {
      return `The name of person "${key}" is longer than ${maxPersonNameLength} characters. Shorten it.`
    }
  }

  for (const [domain, { mailboxes }] of Object.entries(config.domains)) {
    for (const [name, mailbox] of Object.entries(mailboxes)) {
      if (!mailboxNamePattern.test(name)) {
        return `Mailbox name "${name}" on ${domain} is not valid. Use lower-case letters, digits, dots, dashes or underscores.`
      }

      if (!isWellFormed(name)) {
        return `Mailbox name "${name}" on ${domain} is not valid. ${badEnds}`
      }

      if (name.length > maxLocalPartLength) {
        return `Mailbox name "${name}" on ${domain} is longer than ${maxLocalPartLength} characters. Shorten it.`
      }

      const tooLong = addressTooLong(name, domain)

      if (tooLong !== undefined) {
        return tooLong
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

  return findAppProblem(config)
}

function findAppProblem(config: MailConfig): string | undefined {
  for (const [name, app] of Object.entries(config.apps ?? {})) {
    if (!appNamePattern.test(name)) {
      return `App name "${name}" is not valid. Use lower-case letters, digits and dashes.`
    }

    if (!isWellFormed(name)) {
      return `App name "${name}" is not valid. Start and end it with a letter or digit.`
    }

    if (name.length > maxAppNameLength) {
      return `App name "${name}" is longer than ${maxAppNameLength} characters. Shorten it.`
    }

    if (!Object.hasOwn(config.domains, app.domain)) {
      return `App ${name} uses the domain ${app.domain}, which is not under domains. Add the domain or fix the name.`
    }

    if (app.senders.length === 0) {
      return `App ${name} needs at least one sender, for example senders: ['no-reply'].`
    }

    for (const sender of app.senders) {
      if (!mailboxNamePattern.test(sender)) {
        return `Sender "${sender}" of app ${name} is not valid. Use lower-case letters, digits, dots, dashes or underscores.`
      }

      if (!isWellFormed(sender)) {
        return `Sender "${sender}" of app ${name} is not valid. ${badEnds}`
      }

      if (sender.length > maxLocalPartLength) {
        return `Sender "${sender}" of app ${name} is longer than ${maxLocalPartLength} characters. Shorten it.`
      }

      const tooLong = addressTooLong(sender, app.domain)

      if (tooLong !== undefined) {
        return tooLong
      }
    }

    for (const viewer of app.viewers) {
      if (!Object.hasOwn(config.people, viewer)) {
        return `App ${name} lists "${viewer}" as a viewer, but there is no person named "${viewer}" under people. Add them or remove the name.`
      }
    }

    if (app.series !== undefined) {
      const problem = findSeriesProblem(config, name, app.senders, app.series)

      if (problem !== undefined) {
        return problem
      }
    }
  }

  return undefined
}

function findSeriesProblem(
  config: MailConfig,
  name: string,
  senders: readonly string[],
  series: { from: string; postalAddress: string }
): string | undefined {
  if (config.series === undefined) {
    return seriesProviderMessage
  }

  if (series.postalAddress.trim() === '') {
    return postalAddressMessage(name)
  }

  // The footer puts it on one line of the text body.
  if (lineBreakPattern.test(series.postalAddress)) {
    return `The postalAddress of ${name} must fit on one line. Separate its parts with commas.`
  }

  if ([...series.postalAddress].length > maxPostalAddressLength) {
    return `The postalAddress of ${name} is longer than ${maxPostalAddressLength} characters. Shorten it.`
  }

  if (!senders.includes(series.from)) {
    return `Series for ${name} send from "${series.from}", which is not one of its senders. Add "${series.from}" to senders or use one of them.`
  }

  return undefined
}
