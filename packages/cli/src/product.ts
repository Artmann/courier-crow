// The product's names. Everything the CLI creates in a Cloudflare account,
// and every rule that finds "ours" again, is named from these, so the names
// live in one place.

export const productName = 'Courier Crow'

// The Worker, the D1 database and the R2 bucket.
export const resourceName = 'courier-crow'

// The folder next to mail.config.ts that holds the deploy credentials and the
// Worker config deploy fills in.
export const localFolder = '.courier-crow'

export const credentialsPath = `${localFolder}/credentials.json`

// Access policies and the catch-all rule.
export const appsPolicyName = `${productName} apps`
export const catchAllRuleName = `${productName} catch-all`
export const deployPolicyName = `${productName} deploy`
export const peoplePolicyName = `${productName} people`
export const unsubscribePolicyName = `${productName} unsubscribe`

// Access applications: the app on its hostname, and the public unsubscribe
// page on <hostname>/u/*.
export const applicationName = productName
export const unsubscribeApplicationName = `${productName} unsubscribe page`

// Service tokens: "courier-crow deploy <hostname>" and
// "courier-crow app <app> <hostname>".
const deployTokenPrefix = `${resourceName} deploy `
const appTokenPrefix = `${resourceName} app `

export function deployTokenName(hostname: string): string {
  return `${deployTokenPrefix}${hostname}`
}

export function appTokenName(app: string, hostname: string): string {
  return `${appTokenPrefix}${app} ${hostname}`
}

// The hostname a deploy token is named for, or undefined for any other token.
export function hostnameOfDeployToken(name: string): string | undefined {
  return name.startsWith(deployTokenPrefix) && name.length > deployTokenPrefix.length
    ? name.slice(deployTokenPrefix.length)
    : undefined
}

// The app and hostname an app token is named for, or undefined for any other
// token. App names have no spaces, so the first space ends the app.
export function appOfAppToken(
  name: string
): { app: string; hostname: string } | undefined {
  if (!name.startsWith(appTokenPrefix)) {
    return undefined
  }

  const rest = name.slice(appTokenPrefix.length)
  const match = /^([a-z0-9-]+) (.+)$/.exec(rest)

  return match?.[1] === undefined || match[2] === undefined
    ? undefined
    : { app: match[1], hostname: match[2] }
}
