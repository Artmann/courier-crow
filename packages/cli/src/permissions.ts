// The permissions of the Cloudflare API token, by their names in the
// dashboard. One list, so the messages and the README say the same.
export const accountPermissions = {
  accessApplications: 'Account > Access: Apps and Policies > Edit',
  accessOrganization:
    'Account > Access: Organizations, Identity Providers, and Groups > Edit',
  accessServiceTokens: 'Account > Access: Service Tokens > Edit',
  buckets: 'Account > Workers R2 Storage > Edit',
  databases: 'Account > D1 > Edit',
  workers: 'Account > Workers Scripts > Edit'
} as const

export const zonePermissions = [
  'Zone > Workers Routes > Edit',
  'Zone > DNS > Edit',
  'Zone > Email Routing Rules > Edit',
  'Zone > Email Sending > Edit'
] as const

export const requiredPermissions: readonly string[] = [
  accountPermissions.databases,
  accountPermissions.buckets,
  accountPermissions.workers,
  accountPermissions.accessApplications,
  accountPermissions.accessServiceTokens,
  accountPermissions.accessOrganization,
  ...zonePermissions
]

// How to create the token, one line per entry, for crow init and crow doctor.
export const tokenSteps: readonly string[] = [
  'Create a Cloudflare API token: My Profile > API Tokens > Create Token > Create Custom Token, with these permissions:',
  ...requiredPermissions.map((permission) => `- ${permission}`),
  'Include your account under Account Resources, and the zones of your domains and of the app hostname (or all zones) under Zone Resources.'
]

export const tokenInstructions =`Create a token in the Cloudflare dashboard under My Profile > API Tokens with these permissions: ${requiredPermissions.join(', ')}.`
