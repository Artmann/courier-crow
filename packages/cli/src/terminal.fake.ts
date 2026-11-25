// A fake terminal, for tests. Not shipped: the package's files leave out
// *.fake.ts.
import { Effect, Layer } from 'effect'

import { maxInputCharacters, Terminal } from './terminal'

export interface TerminalFakeOptions {
  // The typed answers, one per question, in order.
  answers?: readonly string[]
  // The answers to hidden questions. They are never recorded in lines.
  hiddenAnswers?: readonly string[]
  // What is piped in on stdin.
  input?: string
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
  const hiddenAnswers = [...(options.hiddenAnswers ?? [])]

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
      askHidden: (question) =>
        Effect.sync(() => {
          lines.push(`? ${question}`)
          entries.push({ stream: 'stdout', text: `? ${question}` })

          return hiddenAnswers.shift() ?? ''
        }),
      readInput: () =>
        Effect.sync(() => (options.input ?? '').slice(0, maxInputCharacters + 1)),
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
