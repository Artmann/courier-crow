import { createInterface } from 'node:readline'

import { Context, Effect, Layer } from 'effect'

interface TerminalShape {
  // Asks one question and returns the typed line. An empty string when the
  // input ends.
  ask: (question: string) => Effect.Effect<string>
  // Like ask, but what is typed is not shown. For secrets.
  askHidden: (question: string) => Effect.Effect<string>
  // Everything piped in on stdin, at most maxInputCharacters and one more.
  readInput: () => Effect.Effect<string>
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

// More than this is not a value anyone pastes.
export const maxInputCharacters = 10_000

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

interface HiddenStreams {
  input: NodeJS.ReadableStream & { isRaw?: boolean; setRawMode?: (mode: boolean) => unknown }
  output: NodeJS.WritableStream
}

// Asks one question without showing what is typed. Enter or Ctrl+D ends the
// answer, Ctrl+C gives an empty one, backspace removes a character. A
// pasted value arrives in one piece and ends at its line break.
export function askHiddenLine(
  question: string,
  streams: HiddenStreams = { input: process.stdin, output: process.stdout }
): Promise<string> {
  return new Promise<string>((resolve) => {
    const { input, output } = streams
    const wasRaw = input.isRaw === true
    let value = ''

    output.write(`${question} `)
    input.setRawMode?.(true)

    const finish = (answer: string) => {
      input.removeListener('data', onData)
      input.removeListener('end', onEnd)
      input.setRawMode?.(wasRaw)
      input.pause()
      output.write('\n')
      resolve(answer)
    }

    const onEnd = () => finish(value)

    function onData(chunk: Buffer | string) {
      for (const character of chunk.toString()) {
        if (character === '\r' || character === '\n' || character === '\u0004') {
          finish(value)

          return
        }

        if (character === '\u0003') {
          finish('')

          return
        }

        if (character === '\u007f' || character === '\b') {
          value = value.slice(0, -1)
        } else if (value.length <= maxInputCharacters) {
          value += character
        }
      }
    }

    input.on('data', onData)
    input.on('end', onEnd)
    input.resume()
  })
}

// Reads stdin to its end, stopping one character past the limit.
async function readStdin(): Promise<string> {
  const reader = Bun.stdin.stream().getReader()
  const decoder = new TextDecoder()
  let text = ''

  try {
    while (text.length <= maxInputCharacters) {
      const { done, value } = await reader.read()

      if (done) {
        break
      }

      text += decoder.decode(value, { stream: true })
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }

  return text.slice(0, maxInputCharacters + 1)
}

export const TerminalLive: Layer.Layer<Terminal> = Layer.succeed(
  Terminal,
  Terminal.of({
    ask: (question) => Effect.promise(() => askLine(question)),
    askHidden: (question) => Effect.promise(() => askHiddenLine(question)),
    readInput: () => Effect.promise(() => readStdin()),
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
