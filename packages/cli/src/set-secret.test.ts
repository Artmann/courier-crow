import { PassThrough } from 'node:stream'

import { Effect, Layer } from 'effect'
import { expect, test } from 'bun:test'

import { CloudflareFake } from './cloudflare/cloudflare-client.fake'
import { setSecret, SetSecretRefused } from './set-secret'
import { askHiddenLine } from './terminal'
import { TerminalFake } from './terminal.fake'
import type { TerminalEntry, TerminalFakeOptions } from './terminal.fake'
import { secretArguments, wranglerEnvironment, WranglerError } from './wrangler'
import { WranglerFake } from './wrangler.fake'

const key = 're_live_0123456789abcdef'

function setup(
  options: {
    terminal?: TerminalFakeOptions
    wranglerFailure?: WranglerError
    workers?: string[]
  } = {}
) {
  const calls: string[] = []
  const lines: string[] = []
  const entries: TerminalEntry[] = []
  const secrets: string[] = []
  const layer = Layer.mergeAll(
    CloudflareFake({ workers: options.workers ?? ['courier-crow'] }, calls),
    TerminalFake(options.terminal, lines, entries),
    WranglerFake(
      {
        ...(options.wranglerFailure === undefined
          ? {}
          : { failures: { putSecret: options.wranglerFailure } }),
        onSecret: (value) => {
          secrets.push(value)
        }
      },
      calls
    )
  )

  return {
    calls,
    entries,
    lines,
    run: () =>
      Effect.runPromise(
        setSecret('RESEND_API_KEY').pipe(
          Effect.provide(layer),
          Effect.match({
            onFailure: (failure): unknown => ({ _tag: 'Failure', failure }),
            onSuccess: (): unknown => ({ _tag: 'Success' })
          })
        )
      ),
    secrets
  }
}

test('asks for the value without showing it, passes it to wrangler, and never prints it', async () => {
  const { calls, lines, run, secrets } = setup({ terminal: { hiddenAnswers: [` ${key}\n`] } })
  const result = await run()

  expect(result).toEqual({ _tag: 'Success' })
  expect(calls).toEqual(['workerExists courier-crow', 'wrangler putSecret RESEND_API_KEY'])
  expect(secrets).toEqual([key])
  expect(lines).toEqual([
    '? Paste the value of RESEND_API_KEY. It is not shown.',
    'RESEND_API_KEY is set. Series can send now.'
  ])
  expect([...calls, ...lines].some((line) => line.includes(key))).toEqual(false)
})

test('reads the value from stdin when it is piped', async () => {
  const { lines, run, secrets } = setup({
    terminal: { input: `${key}\n`, stdinIsTerminal: false }
  })

  await run()

  expect(secrets).toEqual([key])
  expect(lines).toEqual(['RESEND_API_KEY is set. Series can send now.'])
})

test.each([
  ['no value', '   ', 'No value was given, so nothing was changed. Paste the key when asked, or pipe it in: bunx couriercrow set-secret RESEND_API_KEY < key.txt'],
  ['a value on two lines', 're_one\nre_two', 'The value must be one line, so nothing was changed. Check what you pasted and try again.'],
  ['a value that is too long', 'x'.repeat(10_001), 'That value is too long for an API key, so nothing was changed. Check what you pasted and try again.']
])('refuses %s and changes nothing', async (_situation, value, message) => {
  const { calls, run, secrets } = setup({ terminal: { input: value, stdinIsTerminal: false } })
  const result = await run()

  expect(result).toEqual({ _tag: 'Failure', failure: new SetSecretRefused({ message }) } as never)
  expect(secrets).toEqual([])
  expect(calls).toEqual(['workerExists courier-crow'])
})

test('refuses before asking when the app is not deployed', async () => {
  const { lines, run, secrets } = setup({ terminal: { hiddenAnswers: [key] }, workers: [] })
  const result = await run()

  expect(result).toEqual({
    _tag: 'Failure',
    failure: new SetSecretRefused({
      message:
        'The Courier Crow app is not deployed yet, so it has nowhere to keep the key. Run bunx couriercrow deploy first, then run bunx couriercrow set-secret RESEND_API_KEY again.'
    })
  } as never)
  expect(lines).toEqual([])
  expect(secrets).toEqual([])
})

test('a failing wrangler is reported without the value', async () => {
  const failure = new WranglerError({ message: 'wrangler secret put failed. See the output above.' })
  const { lines, run } = setup({ terminal: { hiddenAnswers: [key] }, wranglerFailure: failure })
  const result = await run()

  expect(result).toEqual({ _tag: 'Failure', failure } as never)
  expect(lines.some((line) => line.includes(key))).toEqual(false)
})

test('wrangler gets the name of the secret and the Worker, never the value, and the value is not in its environment', () => {
  const environment = wranglerEnvironment(
    { PATH: '/usr/bin' },
    { accountId: 'acct', token: 'token' }
  )

  expect(secretArguments('RESEND_API_KEY')).toEqual([
    'secret',
    'put',
    'RESEND_API_KEY',
    '--name',
    'courier-crow'
  ])
  expect(Object.values(environment).includes(key)).toEqual(false)
})

test('the hidden prompt does not echo what is typed, and takes a pasted value at once', async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  const written: string[] = []

  output.on('data', (chunk: Buffer) => {
    written.push(chunk.toString())
  })

  const answer = askHiddenLine('Key?', { input, output })

  input.write(`${key}\r`)

  expect(await answer).toEqual(key)
  expect(written.join('')).toEqual('Key? \n')
})

test('the hidden prompt handles backspace and gives nothing on Ctrl+C', async () => {
  const typed = new PassThrough()
  const cancelled = new PassThrough()
  const output = new PassThrough()

  const first = askHiddenLine('Key?', { input: typed, output })

  typed.write('re_x\u007fy\n')

  const second = askHiddenLine('Key?', { input: cancelled, output })

  cancelled.write('re_\u0003')

  expect([await first, await second]).toEqual(['re_y', ''])
})
