import { defineConfig, devices } from '@playwright/test'

// Browser tests only, run with `bun run test:browser`. They are not part of
// `bun run test`: the file names end in .browser.ts, which Bun's test runner
// does not pick up.
export default defineConfig({
  forbidOnly: process.env['CI'] !== undefined,
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  reporter: 'list',
  testDir: 'browser',
  testMatch: '**/*.browser.ts'
})
