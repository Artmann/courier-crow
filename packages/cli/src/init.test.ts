import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { Effect, Layer } from 'effect'
import { afterEach, beforeEach, expect, test } from 'bun:test'

import { cliVersion, parseArguments } from './bin'
import { initProject, InitRefused } from './init'
import type { InitFlags } from './init'
import { loadConfig } from './load-config'
import { tokenSteps } from './permissions'
import { TerminalFake } from './terminal.fake'
import type { TerminalFakeOptions } from './terminal.fake'

let directory = ''

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'courier-crow-init-'))
})

afterEach(async () => {
  await rm(directory, { force: true, recursive: true })
})

const flags = {
  domain: 'acme.dev',
  email: 'chris@example.com',
  hostname: 'mail.acme.dev',
  mailbox: 'hello',
  name: 'Chris'
}

function run(given: InitFlags, terminal: TerminalFakeOptions = {}, fromSource = false) {
  const lines: string[] = []
  const layer = Layer.mergeAll(TerminalFake(terminal, lines))

  return {
    lines,
    result: Effect.runPromise(
      initProject(directory, given, { fromSource }).pipe(Effect.provide(layer), Effect.result)
    )
  }
}

async function files(): Promise<Record<string, string>> {
  const names = (await readdir(directory)).sort()
  const contents: Record<string, string> = {}

  for (const name of names) {
    contents[name] = await readFile(join(directory, name), 'utf8')
  }

  return contents
}

// init writes the version of the command line that runs it, which changes
// with every release.
const packageJson = `{
  "private": true,
  "type": "module",
  "scripts": {
    "deploy": "crow deploy",
    "doctor": "crow doctor",
    "plan": "crow plan"
  },
  "dependencies": {
    "couriercrow": "^${cliVersion}"
  }
}
`

function configFor(answers: {
  domain: string
  email: string
  hostname: string
  key: string
  mailbox: string
  name: string
}): string {
  return `import { defineMail } from 'couriercrow'

export default defineMail({
  // Where the web app lives. It must be on a domain in your Cloudflare
  // account. Deploy gives the app this hostname and puts Cloudflare Access in
  // front of it.
  app: { hostname: '${answers.hostname}' },

  // The domains you receive and send mail for. Each one must be a zone in
  // your Cloudflare account that uses Cloudflare's nameservers.
  domains: {
    '${answers.domain}': {
      // One entry per address: ${answers.mailbox} is ${answers.mailbox}@${answers.domain}. Each mailbox lists
      // the people who can read it and send from it. Everyone in a mailbox
      // sees the same mail and the same drafts.
      mailboxes: {
        '${answers.mailbox}': { people: ['${answers.key}'] }
      }
    }
  },

  // Everyone who can sign in, with the email address they sign in with. The
  // name is the sender name on the mail they send.
  people: {
    '${answers.key}': { email: '${answers.email}', name: '${answers.name}' }
  }
})
`
}

const gitignore = `node_modules
.courier-crow
.env
`

const environmentExample = `# Copy this file to .env and fill in both values. The crow command reads them
# from .env in the folder you run it from. Never commit .env.

# The id of your Cloudflare account: the dashboard shows it on the overview
# page of any domain, under API.
CLOUDFLARE_ACCOUNT_ID=

# An API token with the permissions crow init and crow doctor list.
CLOUDFLARE_API_TOKEN=
`

const nextSteps = [
  '',
  'Next steps:',
  '  1. Install the command line: bun install',
  ...tokenSteps.map((line, index) => (index === 0 ? `  2. ${line}` : `     ${line}`)),
  '  3. Copy .env.example to .env and fill in CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN.',
  '  4. Check the setup: bun run doctor',
  '  5. See what deploy would change: bun run plan',
  '  6. Deploy: bun run deploy',
  '',
  'The package scripts run the crow command installed in this folder. Elsewhere, type bunx couriercrow <command>.'
]

test('with every flag, writes the four files and prints the next steps', async () => {
  const { lines, result } = run(flags, { stdinIsTerminal: false })

  expect(await result).toEqual(expect.objectContaining({ _tag: 'Success' }))
  expect(await files()).toEqual({
    '.env.example': environmentExample,
    '.gitignore': gitignore,
    'mail.config.ts': configFor({ ...flags, key: 'chris' }),
    'package.json': packageJson
  })
  expect(lines).toEqual([
    'Created package.json, mail.config.ts, .gitignore and .env.example.',
    ...nextSteps
  ])
})

test('in a terminal, asks for what the flags do not give', async () => {
  const { lines, result } = run(
    { mailbox: 'support' },
    { answers: ['acme.dev', '', "Sam O'Neil", 'sam@example.com'] }
  )

  expect(await result).toEqual(expect.objectContaining({ _tag: 'Success' }))
  expect(lines.filter((line) => line.startsWith('? '))).toEqual([
    '? The domain to receive mail for. It must be a zone in your Cloudflare account (for example acme.dev):',
    '? The hostname of the web app, on a domain in your Cloudflare account [mail.acme.dev]:',
    '? Your name, the sender name on your mail:',
    '? Your email address, to sign in with:'
  ])
  expect((await files())['mail.config.ts']).toEqual(
    configFor({
      domain: 'acme.dev',
      email: 'sam@example.com',
      hostname: 'mail.acme.dev',
      key: 'sam',
      mailbox: 'support',
      name: "Sam O\\'Neil"
    })
  )
})

test('in a terminal, an answer the config refuses is asked again with the reason', async () => {
  const { lines, result } = run(
    {},
    {
      answers: [
        'acme',
        'acme.dev',
        'Hello!',
        'hello',
        'acme.dev',
        '',
        'Chris',
        'nope',
        'chris@example.com'
      ]
    }
  )
  const domainQuestion =
    '? The domain to receive mail for. It must be a zone in your Cloudflare account (for example acme.dev):'
  const mailboxQuestion =
    '? The mailbox to create on that domain, the part before the @ (for example hello):'
  const hostnameQuestion =
    '? The hostname of the web app, on a domain in your Cloudflare account [mail.acme.dev]:'
  const emailQuestion = '? Your email address, to sign in with:'

  expect(await result).toEqual(expect.objectContaining({ _tag: 'Success' }))
  expect(lines.slice(0, 13)).toEqual([
    domainQuestion,
    "domains.acme is not a domain name. Write the domain in lower case, for example 'acme.dev'.",
    domainQuestion,
    mailboxQuestion,
    'Mailbox name "hello!" on acme.dev is not valid. Use lower-case letters, digits, dots, dashes or underscores.',
    mailboxQuestion,
    hostnameQuestion,
    'app.hostname cannot be the same as a mail domain (acme.dev). Use a subdomain such as mail.acme.dev.',
    hostnameQuestion,
    '? Your name, the sender name on your mail:',
    emailQuestion,
    "people.chris.email must be an email address, for example 'chris@example.com'.",
    emailQuestion
  ])
  expect((await files())['mail.config.ts']).toEqual(configFor({ ...flags, key: 'chris' }))
})

test('in a source checkout, step 1 links the command line instead of installing it', async () => {
  const { lines, result } = run(flags, { stdinIsTerminal: false }, true)

  expect(await result).toEqual(expect.objectContaining({ _tag: 'Success' }))
  expect(lines.filter((line) => line.startsWith('  1. '))).toEqual([
    '  1. Link the command line of your Courier Crow checkout: bun link --save couriercrow (run bun link in its packages/cli first)'
  ])
})

// The written file is loaded the way crow plan loads it, with couriercrow
// resolved to this package.
async function loadWritten() {
  await mkdir(join(directory, 'node_modules'))
  await symlink(resolve(import.meta.dir, '..'), join(directory, 'node_modules', 'couriercrow'))

  return Effect.runPromise(loadConfig(join(directory, 'mail.config.ts')))
}

test('the config from the flags passes validation', async () => {
  await run(flags, { stdinIsTerminal: false }).result

  expect<unknown>(await loadWritten()).toEqual({
    app: { hostname: 'mail.acme.dev' },
    domains: { 'acme.dev': { mailboxes: { hello: { people: ['chris'] } } } },
    people: { chris: { email: 'chris@example.com', name: 'Chris' } }
  })
})

test('the config from the questions passes validation', async () => {
  await run({}, { answers: ['acme.dev', 'support', 'inbox.acme.dev', "Sam O'Neil", 'sam@example.com'] })
    .result

  expect<unknown>(await loadWritten()).toEqual({
    app: { hostname: 'inbox.acme.dev' },
    domains: { 'acme.dev': { mailboxes: { support: { people: ['sam'] } } } },
    people: { sam: { email: 'sam@example.com', name: "Sam O'Neil" } }
  })
})

test('changes nothing in a folder that has a mail.config.ts', async () => {
  await writeFile(join(directory, 'mail.config.ts'), 'mine')

  const { lines, result } = run(flags)

  expect(await result).toEqual(
    expect.objectContaining({
      failure: new InitRefused({ message: 'mail.config.ts already exists here. Nothing was changed.' })
    })
  )
  expect(await files()).toEqual({ 'mail.config.ts': 'mine' })
  expect(lines).toEqual([])
})

test('without a terminal, needs every flag', async () => {
  const { result } = run({ domain: 'acme.dev' }, { stdinIsTerminal: false })

  expect(await result).toEqual(
    expect.objectContaining({
      failure: new InitRefused({
        message:
          'Run bunx couriercrow init in a terminal, or pass --hostname, --domain, --mailbox, --name and --email.'
      })
    })
  )
  expect(await files()).toEqual({})
})

test('keeps files that exist and says what to add to them', async () => {
  await writeFile(join(directory, 'package.json'), '{ "name": "mine" }\n')
  await writeFile(join(directory, '.gitignore'), 'dist\n')

  const { lines, result } = run(flags)

  expect(await result).toEqual(expect.objectContaining({ _tag: 'Success' }))
  expect(await files()).toEqual({
    '.env.example': environmentExample,
    '.gitignore': 'dist\n',
    'mail.config.ts': configFor({ ...flags, key: 'chris' }),
    'package.json': '{ "name": "mine" }\n'
  })
  expect(lines.slice(0, 3)).toEqual([
    'Created mail.config.ts and .env.example.',
    'package.json exists already and was left as it is. Add the command line to it with bun add couriercrow, and the scripts "doctor": "crow doctor", "plan": "crow plan" and "deploy": "crow deploy".',
    '.gitignore exists already and was left as it is. Make sure it lists node_modules, .courier-crow and .env.'
  ])
})

test('refuses answers that do not make a valid config and writes nothing', async () => {
  const { result } = run({ ...flags, hostname: 'acme.dev' }, { stdinIsTerminal: false })

  expect(await result).toEqual(
    expect.objectContaining({
      failure: new InitRefused({
        message:
          'app.hostname cannot be the same as a mail domain (acme.dev). Use a subdomain such as mail.acme.dev.\nNothing was changed. Run bunx couriercrow init again.'
      })
    })
  )
  expect(await files()).toEqual({})
})

test('refuses an empty answer and writes nothing', async () => {
  const { result } = run({}, { answers: [''] })

  expect(await result).toEqual(
    expect.objectContaining({
      failure: new InitRefused({
        message: 'crow init needs a domain to receive mail for. Nothing was changed. Run bunx couriercrow init again.'
      })
    })
  )
  expect(await files()).toEqual({})
})

test('parses init and its flags', () => {
  expect(
    parseArguments([
      'init',
      '--hostname',
      'mail.acme.dev',
      '--domain',
      'acme.dev',
      '--mailbox',
      'hello',
      '--name',
      'Chris Smith',
      '--email',
      'chris@example.com'
    ])
  ).toEqual({
    _tag: 'Init',
    flags: {
      domain: 'acme.dev',
      email: 'chris@example.com',
      hostname: 'mail.acme.dev',
      mailbox: 'hello',
      name: 'Chris Smith'
    }
  })
  expect(parseArguments(['init'])).toEqual({ _tag: 'Init', flags: {} })
  expect(parseArguments(['init', '--name'])).toEqual({
    _tag: 'Usage',
    message: '--name needs a value, for example --name Chris'
  })
})
