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
  }
]

function megabytes(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1)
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

  if (size > maxTarballBytes) {
    problems.push(`${tarball} is ${megabytes(size)} MB. The limit is 5 MB.`)
  }

  return problems
}
