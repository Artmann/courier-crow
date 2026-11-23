import { join } from 'node:path'

import { expect, test } from 'bun:test'

const terminalPath = join(import.meta.dir, 'terminal.ts')

// Runs one question against the real terminal with the given stdin.
async function ask(stdin: 'ignore' | Blob): Promise<string> {
  const script = `
    import { Effect } from 'effect'
    import { Terminal, TerminalLive } from ${JSON.stringify(terminalPath)}

    const answer = await Effect.runPromise(
      Terminal.use((terminal) => terminal.ask('Question?')).pipe(
        Effect.provide(TerminalLive)
      )
    )

    console.log('ANSWER:' + JSON.stringify(answer))
  `
  const child = Bun.spawn({
    cmd: [process.execPath, '-e', script],
    cwd: join(import.meta.dir, '..'),
    stderr: 'ignore',
    stdin,
    stdout: 'pipe',
    timeout: 10_000
  })
  const output = await new Response(child.stdout).text()

  await child.exited

  // The question is printed on the same line, without a newline.
  const line = output.split('\n').find((candidate) => candidate.includes('ANSWER:'))

  return line === undefined ? '' : line.slice(line.indexOf('ANSWER:'))
}

test('answers with an empty string when the input ends', async () => {
  expect(await ask('ignore')).toEqual('ANSWER:""')
})

test('reads the typed line', async () => {
  expect(await ask(new Blob(['yes\n']))).toEqual('ANSWER:"yes"')
})
