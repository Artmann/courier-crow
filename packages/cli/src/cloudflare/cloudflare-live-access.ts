import { EmailAddress } from '@mailbox/core'
import { Effect, Option, Schema } from 'effect'

import {
  applicationUpdateBody,
  CloudflareError,
  mailboxApplicationName,
  unsubscribeApplicationName,
  unsubscribeDomain
} from './cloudflare-client'
import type {
  AccessPolicyInput,
  AccessRule,
  CloudflareShape
} from './cloudflare-client'
import {
  accountError,
  accountNotFound,
  segment
} from './cloudflare-live-api'
import type { LiveApi } from './cloudflare-live-api'
import { peoplePolicyName } from './first-run'
import { accountPermissions } from '../permissions'

// Access sessions last a month.
const sessionDuration = '720h'

const rule = Schema.Struct({
  email: Schema.optional(Schema.Struct({ email: Schema.String })),
  service_token: Schema.optional(Schema.Struct({ token_id: Schema.String }))
})
const include = Schema.optional(Schema.Array(rule))

// Only what the plan needs to read the people who are allowed in.
const policyForPlan = Schema.Struct({
  decision: Schema.String,
  include,
  name: Schema.optional(Schema.String)
})
const policyWithName = Schema.Struct({
  decision: Schema.String,
  id: Schema.String,
  include,
  name: Schema.String
})
const application = Schema.Struct({
  aud: Schema.String,
  domain: Schema.optional(Schema.String),
  id: Schema.String
})
const applicationForPlan = Schema.Struct({
  domain: Schema.optional(Schema.String),
  id: Schema.String
})
const applicationNamed = Schema.Struct({
  domain: Schema.optional(Schema.String),
  id: Schema.String,
  name: Schema.optional(Schema.String)
})
// The whole application as Cloudflare answers it, so an update can send back
// every field it did not mean to change.
const applicationRecord = Schema.Record(Schema.String, Schema.Unknown)
const organization = Schema.Struct({ auth_domain: Schema.String })
const serviceToken = Schema.Struct({
  client_id: Schema.String,
  client_secret: Schema.String,
  id: Schema.String
})
const serviceTokenItem = Schema.Struct({
  client_id: Schema.String,
  id: Schema.String,
  name: Schema.String
})

const decodeEmailAddress = Schema.decodeUnknownOption(EmailAddress)

function encodeRule(item: AccessRule): unknown {
  switch (item._tag) {
    case 'Email':
      return { email: { email: item.email } }
    case 'Everyone':
      return { everyone: {} }
    case 'ServiceToken':
      return { service_token: { token_id: item.tokenId } }
  }
}

// A self-hosted application for the unsubscribe page alone. It is not shown
// in the App Launcher. Its bypass policy lets everyone through, so
// recipients who are not signed in reach the page. A path application is
// more specific than the app's own, so it wins for /u/*.
function unsubscribeApplicationBody(hostname: string): unknown {
  return {
    app_launcher_visible: false,
    domain: unsubscribeDomain(hostname),
    name: unsubscribeApplicationName,
    type: 'self_hosted'
  }
}

// A self-hosted application with a one month session. The session cookie is
// SameSite=Lax, so another site cannot make a signed-in browser post to the
// API with it.
function applicationBody(hostname: string): unknown {
  return {
    domain: hostname,
    name: mailboxApplicationName,
    same_site_cookie_attribute: 'lax',
    session_duration: sessionDuration,
    type: 'self_hosted'
  }
}

function encodePolicy(policy: AccessPolicyInput): unknown {
  return {
    decision: policy.decision,
    include: policy.include.map(encodeRule),
    name: policy.name
  }
}

export function accessMethods(
  api: LiveApi
): Pick<
  CloudflareShape,
  | 'accessApplicationDomain'
  | 'accessApplicationSettings'
  | 'accessPolicies'
  | 'accessPolicyEmails'
  | 'accessTeamDomain'
  | 'createAccessApplication'
  | 'createAccessPolicy'
  | 'createServiceToken'
  | 'createUnsubscribeApplication'
  | 'deleteAccessApplication'
  | 'deleteAccessPolicy'
  | 'deleteServiceToken'
  | 'findAccessApplication'
  | 'mailboxApplications'
  | 'revokeAccessSessions'
  | 'serviceTokens'
  | 'unsubscribeApplications'
  | 'updateAccessApplication'
  | 'updateAccessPolicy'
> {
  const accessError = accountError(
    'Access applications',
    accountPermissions.accessApplications
  )
  const tokensError = accountError(
    'Access service tokens',
    accountPermissions.accessServiceTokens
  )
  const apps = `${api.account}/access/apps`

  // Exact hostname, all pages.
  const applicationsFor = <Item extends Schema.Constraint>(
    item: Item,
    hostname: string
  ) =>
    api.getAll(apps, item, 'Access applications', {
      domain: hostname,
      exact: 'true'
    })

  const readApplication = (applicationId: string) =>
    api
      .get(`${apps}/${segment(applicationId)}`, applicationRecord)
      .pipe(Effect.map((page) => page.result))

  return {
    // GET /accounts/:account/access/apps/:app
    accessApplicationDomain: (applicationId) =>
      readApplication(applicationId).pipe(
        Effect.map((record) =>
          typeof record['domain'] === 'string' ? Option.some(record['domain']) : Option.none()
        ),
        Effect.catchIf(
          (error) => error.kind === 'notFound',
          () => Effect.succeed(Option.none<string>())
        ),
        Effect.mapError(accessError)
      ),

    // GET /accounts/:account/access/apps?domain=<hostname>&exact=true, then
    // GET /accounts/:account/access/apps/:app for its settings.
    accessApplicationSettings: (hostname) =>
      Effect.gen(function* () {
        const applications = yield* applicationsFor(applicationForPlan, hostname)
        const found = applications.find(
          (candidate) => candidate.domain === hostname
        )

        if (found === undefined) {
          return Option.none()
        }

        const record = yield* readApplication(found.id)
        const cookie = record['same_site_cookie_attribute']

        return Option.some({
          id: found.id,
          sameSiteCookie:
            cookie === undefined
              ? Option.none()
              : Option.some(typeof cookie === 'string' ? cookie : null)
        })
      }).pipe(Effect.mapError(accessError)),

    // GET /accounts/:account/access/apps/:app/policies
    accessPolicies: (applicationId) =>
      api
        .getAll(
          `${apps}/${segment(applicationId)}/policies`,
          policyWithName,
          'Access policies'
        )
        .pipe(
          Effect.map((policies) =>
            policies.map((policy) => ({
              decision: policy.decision,
              id: policy.id,
              name: policy.name,
              serviceTokenIds: (policy.include ?? []).flatMap((item) =>
                item.service_token === undefined
                  ? []
                  : [item.service_token.token_id]
              )
            }))
          ),
          Effect.mapError(accessError)
        ),

    // GET /accounts/:account/access/apps?domain=<hostname>&exact=true, then
    // GET /accounts/:account/access/apps/:app/policies. Both paged.
    accessPolicyEmails: () =>
      Effect.gen(function* () {
        const applications = yield* applicationsFor(
          applicationForPlan,
          api.hostname
        )
        const found = applications.find(
          (candidate) => candidate.domain === api.hostname
        )

        if (found === undefined) {
          return []
        }

        const policies = yield* api.getAll(
          `${apps}/${segment(found.id)}/policies`,
          policyForPlan,
          'Access policies'
        )

        // Only the policy deploy writes. An allow policy added by hand stays
        // as it is, so reading it would show the same removals forever.
        return policies
          .filter(
            (policy) =>
              policy.decision === 'allow' && policy.name === peoplePolicyName
          )
          .flatMap((policy) => policy.include ?? [])
          .flatMap((item) => {
            const email =
              item.email === undefined
                ? undefined
                : decodeEmailAddress(item.email.email)

            return email?._tag === 'Some' ? [email.value] : []
          })
      }).pipe(Effect.mapError(accountNotFound)),

    // GET /accounts/:account/access/organizations
    accessTeamDomain: () =>
      api.get(`${api.account}/access/organizations`, organization).pipe(
        Effect.map((page) => page.result.auth_domain),
        Effect.mapError((error) =>
          error.kind === 'forbidden'
            ? new CloudflareError({
                kind: 'forbidden',
                message: `The Cloudflare API token cannot read the Access organization. Add the permission ${accountPermissions.accessOrganization} to the token and run deploy again.`
              })
            : accountNotFound(error)
        )
      ),

    // POST /accounts/:account/access/apps
    createAccessApplication: (hostname) =>
      api
        .write('POST', apps, applicationBody(hostname), application)
        .pipe(
          Effect.map((created) => ({ audience: created.aud, id: created.id })),
          Effect.mapError(accessError)
        ),

    // POST /accounts/:account/access/apps/:app/policies
    createAccessPolicy: (applicationId, policy) =>
      api
        .write(
          'POST',
          `${apps}/${segment(applicationId)}/policies`,
          encodePolicy(policy),
          Schema.Unknown
        )
        .pipe(Effect.asVoid, Effect.mapError(accessError)),

    // POST /accounts/:account/access/service_tokens. Never expires: the
    // deploy credentials stop working silently otherwise.
    createServiceToken: (name) =>
      api
        .write(
          'POST',
          `${api.account}/access/service_tokens`,
          { duration: 'forever', name },
          serviceToken
        )
        .pipe(
          Effect.map((created) => ({
            clientId: created.client_id,
            clientSecret: created.client_secret,
            id: created.id
          })),
          Effect.mapError(tokensError)
        ),

    // POST /accounts/:account/access/apps
    createUnsubscribeApplication: (hostname) =>
      api
        .write('POST', apps, unsubscribeApplicationBody(hostname), application)
        .pipe(
          Effect.map((created) => ({ audience: created.aud, id: created.id })),
          Effect.mapError(accessError)
        ),

    // DELETE /accounts/:account/access/apps/:app
    deleteAccessApplication: (applicationId) =>
      api.remove(`${apps}/${segment(applicationId)}`).pipe(Effect.mapError(accessError)),

    // DELETE /accounts/:account/access/apps/:app/policies/:policy
    deleteAccessPolicy: (applicationId, policy) =>
      api
        .remove(`${apps}/${segment(applicationId)}/policies/${segment(policy)}`)
        .pipe(Effect.mapError(accessError)),

    // DELETE /accounts/:account/access/service_tokens/:token
    deleteServiceToken: (token) =>
      api
        .remove(`${api.account}/access/service_tokens/${segment(token)}`)
        .pipe(Effect.mapError(tokensError)),

    // GET /accounts/:account/access/apps?domain=<hostname>&exact=true
    findAccessApplication: (hostname) =>
      applicationsFor(application, hostname).pipe(
        Effect.map((applications) =>
          Option.fromNullishOr(
            applications.find((candidate) => candidate.domain === hostname)
          ).pipe(
            Option.map((found) => ({ audience: found.aud, id: found.id }))
          )
        ),
        Effect.mapError(accessError)
      ),

    // GET /accounts/:account/access/apps, all pages: ours by name, without
    // a path.
    mailboxApplications: () =>
      api.getAll(apps, applicationNamed, 'Access applications').pipe(
        Effect.map((applications) =>
          applications.flatMap((candidate) =>
            candidate.name === mailboxApplicationName &&
            candidate.domain !== undefined &&
            candidate.domain !== '' &&
            !candidate.domain.includes('/')
              ? [{ domain: candidate.domain, id: candidate.id }]
              : []
          )
        ),
        Effect.mapError(accessError)
      ),

    // POST /accounts/:account/access/organizations/revoke_user
    revokeAccessSessions: (email) =>
      api
        .write(
          'POST',
          `${api.account}/access/organizations/revoke_user`,
          { email },
          Schema.Unknown
        )
        .pipe(Effect.asVoid, Effect.mapError(accessError)),

    // GET /accounts/:account/access/service_tokens
    serviceTokens: () =>
      api
        .getAll(
          `${api.account}/access/service_tokens`,
          serviceTokenItem,
          'Access service tokens'
        )
        .pipe(
          Effect.map((tokens) =>
            tokens.map((token) => ({
              clientId: token.client_id,
              id: token.id,
              name: token.name
            }))
          ),
          Effect.mapError(tokensError)
        ),

    // GET /accounts/:account/access/apps, all pages: ours by name and path.
    unsubscribeApplications: () =>
      api.getAll(apps, applicationNamed, 'Access applications').pipe(
        Effect.map((applications) =>
          applications.flatMap((candidate) =>
            candidate.name === unsubscribeApplicationName &&
            candidate.domain !== undefined &&
            candidate.domain.endsWith('/u/*')
              ? [{ domain: candidate.domain, id: candidate.id }]
              : []
          )
        ),
        Effect.mapError(accessError)
      ),

    // GET, then PUT /accounts/:account/access/apps/:app. The API has no
    // partial update, so the application is read and its writable fields
    // are sent back, with only the session cookie changed. Settings changed
    // by hand stay. Policies are not sent; they stay attached.
    updateAccessApplication: (applicationId) =>
      Effect.gen(function* () {
        const record = yield* readApplication(applicationId)

        yield* api.write(
          'PUT',
          `${apps}/${segment(applicationId)}`,
          applicationUpdateBody(record),
          Schema.Unknown
        )
      }).pipe(Effect.mapError(accessError)),

    // PUT /accounts/:account/access/apps/:app/policies/:policy
    updateAccessPolicy: (applicationId, policy, input) =>
      api
        .write(
          'PUT',
          `${apps}/${segment(applicationId)}/policies/${segment(policy)}`,
          encodePolicy(input),
          Schema.Unknown
        )
        .pipe(Effect.asVoid, Effect.mapError(accessError))
  }
}
