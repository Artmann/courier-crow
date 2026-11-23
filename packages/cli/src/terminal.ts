import { createInterface } from 'node:readline/promises'

import { Context, Effect, Layer } from 'effect'

interface TerminalShape {
  // Asks one question and returns the typed line. An empty string when the
  // input ends.
  ask: (question: string) => Effect.Effect<string>
  print: (text: string) => Effect.Effect<void>
  stdinIsTerminal: boolean
  stdoutIsTerminal: boolean
}

// What the person sees and types. Tests replace it.
export class Terminal extends Context.Service<Terminal, TerminalShape>()(
  'Terminal'
) {}

export interface TerminalFakeOptions {
  // The typed answers, one per question, in order.
  answers?: readonly string[]
  stdinIsTerminal?: boolean
  stdoutIsTerminal?: boolean
}

// `lines` collects what was printed and what was asked, in order. A question
// is recorded as `? <question>`.
export function TerminalFake(
  options: TerminalFakeOptions = {},
  lines: string[] = []
): Layer.Layer<Terminal> {
  const answers = [...(options.answers ?? [])]

  return Layer.succeed(
    Terminal,
    Terminal.of({
      ask: (question) =>
        Effect.sync(() => {
          lines.push(`? ${question}`)

          return answers.shift() ?? ''
        }),
      print: (text) =>
        Effect.sync(() => {
          lines.push(text)
        }),
      stdinIsTerminal: options.stdinIsTerminal ?? true,
      stdoutIsTerminal: options.stdoutIsTerminal ?? true
    })
  )
}

export const TerminalLive: Layer.Layer<Terminal> = Layer.succeed(
  Terminal,
  Terminal.of({
    ask: (question) =>
      Effect.promise(async () => {
        const lines = createInterface({
          input: process.stdin,
          output: process.stdout
        })

        try {
          return await lines.question(`${question} `)
        } catch {
          // The input ended before an answer.
          return ''
        } finally {
          lines.close()
        }
      }),
    print: (text) =>
      Effect.sync(() => {
        console.log(text)
      }),
    stdinIsTerminal: process.stdin.isTTY === true,
    stdoutIsTerminal: process.stdout.isTTY === true
  })
)
