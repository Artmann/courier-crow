import { resolve } from 'node:path'

import { expect, test } from 'bun:test'

// examples/github-action/deploy.yml is copied into people's repositories as
// it is, with their Cloudflare secrets.
const path = resolve(import.meta.dir, '..', 'examples', 'github-action', 'deploy.yml')

interface Step {
  uses?: string
  with?: Record<string, unknown>
}

interface Workflow {
  jobs: Record<string, { if?: string; steps: Step[] }>
  on: Record<string, unknown>
  permissions?: unknown
}

async function workflow(): Promise<Workflow> {
  return Bun.YAML.parse(await Bun.file(path).text()) as Workflow
}

test('the token of the workflow can only read the repository', async () => {
  expect((await workflow()).permissions).toEqual({ contents: 'read' })
})

test('every action is pinned to a full commit SHA, with its version in a comment', async () => {
  const text = await Bun.file(path).text()
  const uses = text.split('\n').filter((line) => line.trim().startsWith('- uses:'))

  expect(uses.length > 0).toEqual(true)
  expect(uses.filter((line) => !/uses: [\w.-]+\/[\w.-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/.test(line))).toEqual(
    []
  )
})

test('Bun is a pinned version', async () => {
  const setups = Object.values((await workflow()).jobs)
    .flatMap((job) => job.steps)
    .filter((step) => (step.uses ?? '').startsWith('oven-sh/setup-bun@'))

  expect(setups.map((step) => /^\d+\.\d+\.\d+$/.test(String(step.with?.['bun-version'])))).toEqual([
    true,
    true
  ])
})

test('pull requests from forks never run with the secrets', async () => {
  const { jobs, on } = await workflow()

  expect({
    deploy: jobs['deploy']?.if,
    plan: jobs['plan']?.if,
    triggers: Object.keys(on).sort()
  }).toEqual({
    deploy: "github.event_name == 'push' && github.ref == 'refs/heads/main'",
    plan: "github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository",
    triggers: ['pull_request', 'push']
  })
})
