import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { validateMailConfig } from '@couriercrow/core'
import { Effect, Schema } from 'effect'

import packageJson from '../package.json'
import { tokenSteps } from './permissions'
import { localFolder } from './product'
import { Terminal } from './terminal'

// crow init: the files of a new config repository, written into the current
// folder. It never overwrites a file.

export class InitRefused extends Schema.TaggedError<InitRefused>()('InitRefused', {
  message: Schema.String
}) {}

export interface InitAnswers {
  domain: string
  email: string
  hostname: string
  mailbox: string
  name: string
}

export type InitFlags = Partial<InitAnswers>

export const initFlagNames = ['domain', 'email', 'hostname', 'mailbox', 'name'] as const

export const initFlagExamples: Record<keyof InitAnswers, string> = {
  domain: 'acme.dev',
  email: 'chris@example.com',
  hostname: 'mail.acme.dev',
  mailbox: 'hello',
  name: 'Chris'
}

export const configExistsMessage = 'mail.config.ts already exists here. Nothing was changed.'

export const initNeedsTerminalMessage =
  'Run bunx couriercrow init in a terminal, or pass --hostname, --domain, --mailbox, --name and --email.'

// A string in a single-quoted TypeScript literal.
function quoted(value: string): string {
  return `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`
}

// The key of the person under people: the first word of their name in lower
// case, else the start of their email, else "me".
function personKey(answers: InitAnswers): string {
  const candidates = [answers.name.split(/\s+/)[0] ?? '', answers.email.split('@')[0] ?? '']

  for (const candidate of candidates) {
    const key = candidate.toLowerCase().replace(/[^a-z0-9-]/g, '')

    if (key !== '') {
      return key
    }
  }

  return 'me'
}

export function configFile(answers: InitAnswers): string {
  const key = personKey(answers)

  return `import { defineMail } from 'couriercrow'

export default defineMail({
  // Where the web app lives. It must be on a domain in your Cloudflare
  // account. Deploy gives the app this hostname and puts Cloudflare Access in
  // front of it.
  app: { hostname: ${quoted(answers.hostname)} },

  // The domains you receive and send mail for. Each one must be a zone in
  // your Cloudflare account that uses Cloudflare's nameservers.
  domains: {
    ${quoted(answers.domain)}: {
      // One entry per address: ${answers.mailbox} is ${answers.mailbox}@${answers.domain}. Each mailbox lists
      // the people who can read it and send from it. Everyone in a mailbox
      // sees the same mail and the same drafts.
      mailboxes: {
        ${quoted(answers.mailbox)}: { people: [${quoted(key)}] }
      }
    }
  },

  // Everyone who can sign in, with the email address they sign in with. The
  // name is the sender name on the mail they send.
  people: {
    ${quoted(key)}: { email: ${quoted(answers.email)}, name: ${quoted(answers.name)} }
  }
})
`
}

const packageFile = `${JSON.stringify(
  {
    private: true,
    type: 'module',
    scripts: { deploy: 'crow deploy', doctor: 'crow doctor', plan: 'crow plan' },
    dependencies: { couriercrow: `^${packageJson.version}` }
  },
  null,
  2
)}\n`

const gitignoreFile = `node_modules
${localFolder}
.env
`

const environmentExampleFile = `# Copy this file to .env and fill in both values. The crow command reads them
# from .env in the folder you run it from. Never commit .env.

# The id of your Cloudflare account: the dashboard shows it on the overview
# page of any domain, under API.
CLOUDFLARE_ACCOUNT_ID=

# An API token with the permissions crow init and crow doctor list.
CLOUDFLARE_API_TOKEN=
`

// In the order they are asked. The flag of each is its key in InitAnswers.
const questions: ReadonlyArray<{
  flag: keyof InitAnswers
  label: string
  question: (answers: Partial<InitAnswers>) => string
}> = [
  {
    flag: 'domain',
    label: 'a domain to receive mail for',
    question: () =>
      'The domain to receive mail for. It must be a zone in your Cloudflare account (for example acme.dev):'
  },
  {
    flag: 'mailbox',
    label: 'a mailbox',
    question: () => 'The mailbox to create on that domain, the part before the @ (for example hello):'
  },
  {
    flag: 'hostname',
    label: 'the hostname of the web app',
    question: (answers) =>
      `The hostname of the web app, on a domain in your Cloudflare account [mail.${answers.domain ?? 'acme.dev'}]:`
  },
  { flag: 'name', label: 'your name', question: () => 'Your name, the sender name on your mail:' },
  {
    flag: 'email',
    label: 'your email address',
    question: () => 'Your email address, to sign in with:'
  }
]

// Domains, hostnames and mailbox names are lower case in the config.
function normalized(answers: InitAnswers): InitAnswers {
  return {
    ...answers,
    domain: answers.domain.toLowerCase(),
    hostname: answers.hostname.toLowerCase(),
    mailbox: answers.mailbox.toLowerCase()
  }
}

// The config the answers make. Answers not given yet are filled with the
// examples, which pass on their own, so a problem is one of the answers'.
function configOf(given: Partial<InitAnswers>) {
  const domain = given.domain ?? initFlagExamples.domain
  const answers = normalized({
    domain,
    email: given.email ?? initFlagExamples.email,
    hostname: given.hostname ?? `mail.${domain}`,
    mailbox: given.mailbox ?? initFlagExamples.mailbox,
    name: given.name ?? initFlagExamples.name
  })
  const key = personKey(answers)

  return {
    app: { hostname: answers.hostname },
    domains: { [answers.domain]: { mailboxes: { [answers.mailbox]: { people: [key] } } } },
    people: { [key]: { email: answers.email, name: answers.name } }
  }
}

// What the config's own rules say about the answers so far, if anything.
function answersProblem(given: Partial<InitAnswers>) {
  return validateMailConfig(configOf(given)).pipe(
    Effect.match({ onFailure: (error) => error.message, onSuccess: () => undefined })
  )
}

function askAnswers(flags: InitFlags) {
  return Effect.gen(function* () {
    const terminal = yield* Terminal
    const complete = initFlagNames.every((name) => flags[name] !== undefined)

    if (complete) {
      return { ...initFlagExamples, ...flags }
    }

    if (!terminal.stdinIsTerminal) {
      return yield* new InitRefused({ message: initNeedsTerminalMessage })
    }

    const answers: Partial<InitAnswers> = { ...flags }

    for (const { flag, label, question } of questions) {
      if (answers[flag] !== undefined) {
        continue
      }

      // Asked again, with the reason, until the config's rules take the
      // answer. An empty answer (or the end of input) stops.
      for (;;) {
        const typed = (yield* terminal.ask(question(answers))).trim()
        const answer = typed === '' && flag === 'hostname' ? `mail.${answers.domain ?? ''}` : typed

        if (answer === '') {
          return yield* new InitRefused({
            message: `crow init needs ${label}. Nothing was changed. Run bunx couriercrow init again.`
          })
        }

        const problem = yield* answersProblem({ ...answers, [flag]: answer })

        if (problem === undefined) {
          answers[flag] = answer

          break
        }

        yield* terminal.warn(problem)
      }
    }

    return { ...initFlagExamples, ...answers }
  })
}

function joined(names: readonly string[]): string {
  return names.length <= 1
    ? (names[0] ?? '')
    : `${names.slice(0, -1).join(', ')} and ${names.at(-1) ?? ''}`
}

const keptMessages: Record<string, string> = {
  '.env.example': '.env.example exists already and was left as it is.',
  '.gitignore':
    '.gitignore exists already and was left as it is. Make sure it lists node_modules, .courier-crow and .env.',
  'package.json':
    'package.json exists already and was left as it is. Add the command line to it with bun add couriercrow, and the scripts "doctor": "crow doctor", "plan": "crow plan" and "deploy": "crow deploy".'
}

export interface InitOptions {
  // The command line runs from a checkout of the repository, not from an
  // installed package, so couriercrow is linked rather than installed.
  fromSource: boolean
}

const installStep = '  1. Install the command line: bun install'
const linkStep =
  '  1. Link the command line of your Courier Crow checkout: bun link --save couriercrow (run bun link in its packages/cli first)'

export function initProject(directory: string, flags: InitFlags, options: InitOptions) {
  return Effect.gen(function* () {
    const terminal = yield* Terminal
    const exists = (name: string) => Effect.promise(() => Bun.file(join(directory, name)).exists())

    if (yield* exists('mail.config.ts')) {
      return yield* new InitRefused({ message: configExistsMessage })
    }

    const answers = normalized(yield* askAnswers(flags))
    const config = configFile(answers)

    // The same config the file holds, checked before anything is written.
    yield* validateMailConfig(configOf(answers)).pipe(
      Effect.mapError(
        (error) =>
          new InitRefused({ message: `${error.message}\nNothing was changed. Run bunx couriercrow init again.` })
      )
    )

    const created: string[] = []
    const kept: string[] = []

    for (const [name, content] of [
      ['package.json', packageFile],
      ['mail.config.ts', config],
      ['.gitignore', gitignoreFile],
      ['.env.example', environmentExampleFile]
    ] as const) {
      if (name !== 'mail.config.ts' && (yield* exists(name))) {
        kept.push(name)

        continue
      }

      // wx: a file that appeared meanwhile is not overwritten either.
      yield* Effect.tryPromise({
        try: () => writeFile(join(directory, name), content, { flag: 'wx' }),
        catch: (reason) =>
          new InitRefused({
            message: `Could not write ${name}: ${reason instanceof Error ? reason.message : String(reason)}. Check the folder and run bunx couriercrow init again.`
          })
      })
      created.push(name)
    }

    yield* terminal.print(`Created ${joined(created)}.`)

    for (const name of kept) {
      yield* terminal.print(keptMessages[name] ?? `${name} exists already and was left as it is.`)
    }

    for (const line of [
      '',
      'Next steps:',
      options.fromSource ? linkStep : installStep,
      ...tokenSteps.map((line, index) => (index === 0 ? `  2. ${line}` : `     ${line}`)),
      '  3. Copy .env.example to .env and fill in CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN.',
      '  4. Check the setup: bun run doctor',
      '  5. See what deploy would change: bun run plan',
      '  6. Deploy: bun run deploy',
      '',
      'The package scripts run the crow command installed in this folder. Elsewhere, type bunx couriercrow <command>.'
    ]) {
      yield* terminal.print(line)
    }
  })
}
