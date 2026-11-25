// Finds `bunx crow ` in text a person reads. When Courier Crow is not
// installed in the folder, bunx downloads and runs whatever npm package is
// named `crow`, which is not ours. What a person is told to type uses
// `bunx couriercrow <command>` or the package scripts instead.

export interface ShortCommandFinding {
  file: string
  line: number
  text: string
}

const shortCommand = /bunx crow /

export function findShortCommands(
  file: string,
  content: string
): ReadonlyArray<ShortCommandFinding> {
  return content.split('\n').flatMap((text, index) =>
    shortCommand.test(text) ? [{ file, line: index + 1, text: text.trim() }] : []
  )
}
