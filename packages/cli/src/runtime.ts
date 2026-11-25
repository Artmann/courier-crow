// The command line runs on Bun: it uses Bun's files, processes and its
// loading of mail.config.ts. bin/crow.js says so when Node runs it.

export const minimumBunVersion = '1.4.0'

export const nodeMessage =
  "Courier Crow's command line needs Bun. Install it from https://bun.sh, then run bunx couriercrow."

function parts(version: string): number[] {
  return (version.split('-')[0] ?? '').split('.').map((part) => {
    const value = Number.parseInt(part, 10)

    return Number.isNaN(value) ? 0 : value
  })
}

// Undefined when this Bun is new enough. A pre-release counts as its version.
export function bunVersionProblem(version: string): string | undefined {
  const have = parts(version)
  const need = parts(minimumBunVersion)

  for (let index = 0; index < need.length; index += 1) {
    const difference = (have[index] ?? 0) - (need[index] ?? 0)

    if (difference !== 0) {
      return difference > 0
        ? undefined
        : `Courier Crow needs Bun ${minimumBunVersion} or newer. You have ${version}. Run bun upgrade.`
    }
  }

  return undefined
}
