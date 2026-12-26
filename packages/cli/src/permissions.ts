// The permissions of the Cloudflare API token, by their names in the
// dashboard. One list, so the messages, crow doctor and the README say the
// same.
export const accountPermissions = {
  buckets: 'Account > Workers R2 Storage > Edit',
  databases: 'Account > D1 > Edit',
  // An account permission, though its calls are made in a zone.
  emailSending: 'Account > Email Sending > Edit',
  // Only for showing mail that bounced.
  queues: 'Account > Queues > Edit',
  workers: 'Account > Workers Scripts > Edit',
  // One permission for every Access call: applications, policies, service
  // tokens and the organization. Cloudflare's API accepts Zero Trust for
  // each of them.
  zeroTrust: 'Account > Zero Trust > Edit'
} as const

export const zonePermissions = [
  'Zone > Workers Routes > Edit',
  'Zone > DNS > Edit',
  'Zone > Email Routing Rules > Edit',
  // Reading and turning on Email Routing (/email/routing, /email/routing/dns).
  'Zone > Zone Settings > Edit'
] as const

// What crow doctor reads to see that the token reaches each area.
export type PermissionArea =
  | 'buckets'
  | 'databases'
  | 'dns'
  | 'emailRouting'
  | 'emailSending'
  | 'queues'
  | 'workers'
  | 'workersRoutes'
  | 'zeroTrust'
  | 'zoneSettings'

export interface Permission {
  area: PermissionArea
  // Deploy works without it, so crow doctor warns instead of failing.
  isOptional: boolean
  name: string
  scope: 'account' | 'zone'
  // The short key of Cloudflare's token template link, for the permissions
  // whose key Cloudflare documents. The link drops keys it does not know
  // without a word, so the others are left out.
  templateKey: string | undefined
}

export const permissions: readonly Permission[] = [
  { area: 'databases', isOptional: false, name: accountPermissions.databases, scope: 'account', templateKey: 'd1' },
  { area: 'buckets', isOptional: false, name: accountPermissions.buckets, scope: 'account', templateKey: 'workers_r2' },
  {
    area: 'workers',
    isOptional: false,
    name: accountPermissions.workers,
    scope: 'account',
    templateKey: 'workers_scripts'
  },
  { area: 'zeroTrust', isOptional: false, name: accountPermissions.zeroTrust, scope: 'account', templateKey: 'teams' },
  { area: 'workersRoutes', isOptional: false, name: zonePermissions[0], scope: 'zone', templateKey: 'workers_routes' },
  { area: 'dns', isOptional: false, name: zonePermissions[1], scope: 'zone', templateKey: 'dns' },
  { area: 'emailRouting', isOptional: false, name: zonePermissions[2], scope: 'zone', templateKey: undefined },
  // Probed in each zone, where its calls are made.
  { area: 'emailSending', isOptional: false, name: accountPermissions.emailSending, scope: 'zone', templateKey: undefined },
  { area: 'zoneSettings', isOptional: false, name: zonePermissions[3], scope: 'zone', templateKey: 'zone_settings' },
  { area: 'queues', isOptional: true, name: accountPermissions.queues, scope: 'account', templateKey: undefined }
]

export const requiredPermissions: readonly string[] = permissions.map(
  (permission) => permission.name
)

// "Account > D1 > Edit" is the area "Account > D1" at the level Edit.
export function permissionArea(permission: Permission): string {
  return permission.name.replace(/ > (?:Edit|Read)$/, '')
}

export function needsEdit(permission: Permission): boolean {
  return permission.name.endsWith(' > Edit')
}

// "Account > Access: Service Tokens > Edit" as the form shows it:
// "Access: Service Tokens (Edit)".
function formName(permission: Permission): string {
  const parts = permission.name.split(' > ')

  return `${parts.slice(1, -1).join(' > ')} (${parts.at(-1) ?? ''})`
}

const numberWords = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten']

function inWords(count: number): string {
  return numberWords[count] ?? String(count)
}

const linked = permissions.filter((permission) => permission.templateKey !== undefined)
const unlinked = permissions.filter((permission) => permission.templateKey === undefined)

// What the token link carries and what has to be added by hand, from the
// list: the permissions without a template key.
export const linkCoverage = `The link preselects ${inWords(linked.length)} permissions. Add these ${inWords(unlinked.length)} by hand before creating the token: ${unlinked.map(formName).join(', ')}.`

// Cloudflare's link to the "create token" page with permissions chosen
// (developers.cloudflare.com/fundamentals/api/how-to/account-owned-token-template/):
// a user token, every account and zone, named courier-crow. The page
// documents only `*` for accountId, so the link cannot preset one account.
export const tokenTemplateUrl = `https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=${encodeURIComponent(
  JSON.stringify(
    permissions.flatMap((permission) =>
      permission.templateKey === undefined ? [] : [{ key: permission.templateKey, type: 'edit' }]
    )
  )
)}&accountId=%2A&zoneId=all&name=courier-crow`

// How to create the token, one line per entry, for crow init and crow doctor.
export const tokenSteps: readonly string[] = [
  'Create a Cloudflare API token with this link:',
  tokenTemplateUrl,
  linkCoverage,
  `The token needs all ${inWords(permissions.length)}:`,
  ...requiredPermissions.map((permission) => `- ${permission}`),
  'Include your account under Account Resources, and the zones of your domains and of the app hostname (or all zones) under Zone Resources.'
]

export const tokenInstructions = `Create a token in the Cloudflare dashboard under My Profile > API Tokens with these permissions: ${requiredPermissions.join(', ')}. This link opens the form with most of them chosen: ${tokenTemplateUrl} ${linkCoverage}`
