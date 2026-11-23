// The permissions of the Cloudflare API token, by their names in the
// dashboard. One list, so the messages and the README say the same.
export const accountPermissions = {
  accessApplications: 'Account > Access: Apps and Policies > Edit',
  accessOrganization:
    'Account > Access: Organizations, Identity Providers, and Groups > Read',
  accessServiceTokens: 'Account > Access: Service Tokens > Edit',
  databases: 'Account > D1 > Edit',
  buckets: 'Account > Workers R2 Storage > Edit',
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

export const tokenInstructions = `Create a token in the Cloudflare dashboard under My Profile > API Tokens with these permissions: ${requiredPermissions.join(', ')}.`
