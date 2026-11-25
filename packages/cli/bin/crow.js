#!/usr/bin/env bun
// The crow and couriercrow commands. Plain JavaScript, so that Node can read
// it too and say that the command line needs Bun.

if (process.versions.bun === undefined) {
  console.error(
    "Courier Crow's command line needs Bun. Install it from https://bun.sh, then run bunx couriercrow."
  )
  process.exit(1)
}

const { main } = await import('../src/bin.ts')

await main()
