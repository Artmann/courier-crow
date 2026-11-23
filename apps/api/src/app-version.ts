import { Context, Layer } from 'effect'

// The build id of the deployed app. The deploy command fills it into the
// Worker's APP_VERSION variable from the bundle's version.json. A Worker that
// runs unbundled, in tests or in development, answers "dev".
export const AppVersion = Context.Reference<string>('AppVersion', {
  defaultValue: () => 'dev'
})

export function appVersionLayer(value: string | undefined): Layer.Layer<never> {
  const version = (value ?? '').trim()

  return Layer.succeed(AppVersion, version === '' ? 'dev' : version)
}
