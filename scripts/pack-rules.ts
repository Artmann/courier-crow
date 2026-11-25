// What a published tarball may not contain, and how large it may be.

export const maxTarballBytes = 5 * 1024 * 1024

const rules: ReadonlyArray<{ problem: string; test: (path: string) => boolean }> = [
  { problem: 'a source map', test: (path) => path.endsWith('.map') },
  {
    problem: 'a test file',
    test: (path) => /\.test\.tsx?$/.test(path) || /(?:^|\/)[^/]*-world\.ts$/.test(path)
  },
  { problem: 'a .env file', test: (path) => /(?:^|\/)\.env(?:\.[^/]*)?$/.test(path) },
  {
    problem: 'a file from .courier-crow/',
    test: (path) => /(?:^|\/)\.courier-crow\//.test(path)
  },
  { problem: 'a test double', test: (path) => /\.fake\.tsx?$/.test(path) }
]

// The command line is what people install first: npm shows its README.
export function readmeProblems(tarball: string, paths: readonly string[]): string[] {
  return paths.includes('package/README.md') ? [] : [`${tarball} has no README.md.`]
}

function megabytes(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1)
}

// Export conditions only this repository may use. Inside it, the packages
// read each other's sources through "@couriercrow/source"; a bare "source"
// is a name other tools and other packages use too, and would point them at
// TypeScript that is not built.
const internalConditions = new Set(['source'])

// Each condition of a manifest's exports with the subpath it is under.
function conditionsOf(exports: unknown, subpath = '.'): { condition: string; subpath: string }[] {
  if (typeof exports !== 'object' || exports === null || Array.isArray(exports)) {
    return []
  }

  return Object.entries(exports).flatMap(([key, value]) =>
    key.startsWith('.')
      ? conditionsOf(value, key)
      : [{ condition: key, subpath }, ...conditionsOf(value, subpath)]
  )
}

export function exportConditionProblems(
  tarball: string,
  manifest: Readonly<Record<string, unknown>>
): string[] {
  return conditionsOf(manifest['exports'])
    .filter(({ condition }) => internalConditions.has(condition))
    .map(
      ({ condition, subpath }) =>
        `${tarball} has the export condition "${condition}" (in "${subpath}"), which another tool could match and read the TypeScript sources through.`
    )
}

// The problems of one tarball: its name, its size in bytes and the paths in
// it as tar lists them (under package/).
export function packProblems(
  tarball: string,
  size: number,
  paths: readonly string[]
): string[] {
  const problems: string[] = []
  const files = paths.map((path) => path.replace(/^package\//, ''))

  for (const rule of rules) {
    for (const file of files.filter(rule.test)) {
      problems.push(`${tarball} contains ${rule.problem}: ${file}`)
    }
  }

  // A tar with one path twice unpacks the last one only; it means two
  // entries of the manifest point at one file.
  const counts = new Map<string, number>()

  for (const file of files) {
    counts.set(file, (counts.get(file) ?? 0) + 1)
  }

  for (const [file, count] of counts) {
    if (count > 1) {
      problems.push(`${tarball} lists ${file} ${count} times.`)
    }
  }

  if (size > maxTarballBytes) {
    problems.push(`${tarball} is ${megabytes(size)} MB. The limit is 5 MB.`)
  }

  return problems
}
