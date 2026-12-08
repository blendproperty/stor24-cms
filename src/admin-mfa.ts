import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose'
import { Forbidden, type AuthStrategy, type CollectionBeforeLoginHook, type Payload } from 'payload'

export function cmsAdminMfaConfig(env: Record<string, string | undefined>) {
  const { CMS_ACCESS_ISSUER: issuer, CMS_ACCESS_AUDIENCE: audience, CMS_EDITOR_HOST: editorHost } = env
  if (!issuer && !audience && !editorHost) return undefined
  if (!issuer || !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer) ||
      !audience || !/^[a-f0-9]{64}$/.test(audience) ||
      !editorHost || !/^[a-z0-9-]+\.stor24\.co\.za$/.test(editorHost) ||
      editorHost === 'cms.stor24.co.za') {
    throw new Error('CMS MFA requires a Cloudflare team issuer, Access audience, and dedicated editor origin')
  }
  return { issuer, audience, editorOrigin: `https://${editorHost}` }
}

export function createCmsAdminMfa(
  { issuer, audience }: { issuer: string; audience: string },
  keys: JWTVerifyGetKey = createRemoteJWKSet(new URL('/cdn-cgi/access/certs', issuer)),
) {
  async function verifiedEmail(headers: Headers) {
    const assertion = headers.get('cf-access-jwt-assertion')
    if (!assertion || assertion.length > 8192) return undefined
    try {
      const { payload } = await jwtVerify(assertion, keys, {
        algorithms: ['RS256'],
        issuer,
        audience,
        requiredClaims: ['exp', 'iat', 'sub'],
      })
      if (payload.type === 'app' && typeof payload.email === 'string' &&
          Array.isArray(payload.amr) && payload.amr.includes('mfa')) {
        return payload.email.trim().toLowerCase() || undefined
      }
    } catch {
      // An invalid assertion or unavailable signing keys grants no editor privileges.
    }
    return undefined
  }

  const beforeLogin: CollectionBeforeLoginHook = async ({ req, user }) => {
    const email = await verifiedEmail(req.headers)
    if (!email || email !== user.email?.trim().toLowerCase()) throw new Forbidden(req.t)
    return user
  }

  function guardStrategy(strategy: AuthStrategy): AuthStrategy {
    return {
      ...strategy,
      async authenticate(args) {
        const email = await verifiedEmail(args.headers)
        if (!email) return { user: null }
        const result = await strategy.authenticate(args)
        return result.user?.email?.trim().toLowerCase() === email ? result : { user: null }
      },
    }
  }

  function onInit(payload: Payload) {
    const localSession = payload.authStrategies.find(({ name }) => name === 'local-jwt')
    if (!localSession) throw new Error('CMS MFA requires the Payload local session strategy')
    // Editor API keys carry the same privileges as a password session, so only the gated session is accepted.
    payload.authStrategies = [guardStrategy(localSession)]
  }

  return { beforeLogin, onInit }
}
