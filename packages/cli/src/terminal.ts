import { createInterface } from 'node:readline'

import { Context, Effect, Layer } from 'effect'

interface TerminalShape {
  // Asks one question and returns the typed line. An empty string when the
  // input ends.
  ask: (question: string) => Effect.Effect<string>
  print: (text: string) => Effect.Effect<void>
  stdinIsTerminal: boolean
  // A problem that does not stop the run. Goes to stderr at once.
  warn: (text: string) => Effect.Effect<void>
  stdoutIsTerminal: boolean
}

// What the person sees and types. Tests replace it.
export class Terminal extends Context.Service<Terminal, TerminalShape>()(
  'Terminal'
) {}

export interface TerminalFakeOptions {
  // The typed answers, one per question, in order.
  answers?: readonly string[]
  // Runs when a question is asked, to change the world while the person
  // thinks.
  onAsk?: () => void
  stdinIsTerminal?: boolean
  stdoutIsTerminal?: boolean
}

export interface TerminalEntry {
  stream: 'stderr' | 'stdout'
  text: string
}

// `lines` collects what was printed, warned and asked, in order. A question is
// recorded as `? <question>`. `entries` tells which stream each went to: print
// and questions are stdout, warn is stderr.
export function TerminalFake(
  options: TerminalFakeOptions = {},
  lines: string[] = [],
  entries: TerminalEntry[] = []
): Layer.Layer<Terminal> {
  const answers = [...(options.answers ?? [])]

  return Layer.succeed(
    Terminal,
    Terminal.of({
      ask: (question) =>
        Effect.sync(() => {
          lines.push(`? ${question}`)
          entries.push({ stream: 'stdout', text: `? ${question}` })
          options.onAsk?.()

          return answers.shift() ?? ''
        }),
      print: (text) =>
        Effect.sync(() => {
          lines.push(text)
          entries.push({ stream: 'stdout', text })
        }),
      stdinIsTerminal: options.stdinIsTerminal ?? true,
      stdoutIsTerminal: options.stdoutIsTerminal ?? true,
      warn: (text) =>
        Effect.sync(() => {
          lines.push(text)
          entries.push({ stream: 'stderr', text })
        })
    })
  )
}

export interface AskStreams {
  input: NodeJS.ReadableStream
  output: NodeJS.WritableStream
  // Ctrl+C is a key, not a signal, only on a terminal.
  terminal?: boolean
}

// Asks one question. A closed input and Ctrl+C answer with an empty string
// instead of waiting for ever.
export function askLine(
  question: string,
  streams: AskStreams = { input: process.stdin, output: process.stdout }
): Promise<string> {
  return new Promise<string>((resolve) => {
    const lines = createInterface({
      input: streams.input,
      output: streams.output,
      ...(streams.terminal === undefined ? {} : { terminal: streams.terminal })
    })
    let answered = false

    const finish = (answer: string) => {
      if (!answered) {
        answered = true
        resolve(answer)
      }

      lines.close()
    }

    lines.on('close', () => finish(''))
    lines.on('SIGINT', () => finish(''))
    lines.question(`${question} `, finish)
  })
}

export const TerminalLive: Layer.Layer<Terminal> = Layer.succeed(
  Terminal,
  Terminal.of({
    ask: (question) => Effect.promise(() => askLine(question)),
    print: (text) =>
      Effect.sync(() => {
        console.log(text)
      }),
    stdinIsTerminal: process.stdin.isTTY === true,
    stdoutIsTerminal: process.stdout.isTTY === true,
    warn: (text) =>
      Effect.sync(() => {
        console.error(text)
      })
  })
)
