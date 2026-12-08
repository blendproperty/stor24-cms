import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose'
import { Forbidden, type AuthStrategy, type Payload } from 'payload'
import { cmsAdminMfaConfig, createCmsAdminMfa } from '../src/admin-mfa'

const issuer = 'https://stor24-fixture.cloudflareaccess.com'
const audience = 'a'.repeat(64)
const editorOrigin = 'https://studio-fixture.stor24.co.za'
const email = 'editor@example.invalid'

test('MFA configuration treats partial or unsafe settings as a startup error', () => {
  assert.equal(cmsAdminMfaConfig({}), undefined)
  assert.throws(() => cmsAdminMfaConfig({ CMS_ACCESS_ISSUER: issuer }))
  const settings = { CMS_ACCESS_ISSUER: issuer, CMS_ACCESS_AUDIENCE: audience, CMS_EDITOR_HOST: new URL(editorOrigin).hostname }
  assert.deepEqual(cmsAdminMfaConfig(settings), { issuer, audience, editorOrigin })
  assert.throws(() => cmsAdminMfaConfig({ ...settings, CMS_ACCESS_ISSUER: issuer + '.example.invalid' }))
  assert.throws(() => cmsAdminMfaConfig({ ...settings, CMS_EDITOR_HOST: 'cms.stor24.co.za' }))
})

test('only the matching editor with current signed MFA proof can log in or use a CMS session', async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const jwk = await exportJWK(publicKey)
  const keys = createLocalJWKSet({ keys: [{ ...jwk, alg: 'RS256', kid: 'access-fixture' }] })
  const mfa = createCmsAdminMfa({ issuer, audience }, keys)
  const editor = { id: 1, email, collection: 'users' as const, createdAt: '', updatedAt: '' }
  let sessionChecks = 0
  const localSession: AuthStrategy = {
    name: 'local-jwt',
    authenticate({ headers }) {
      sessionChecks++
      return { user: headers.get('authorization') === 'JWT fixture' ? editor : null }
    },
  }
  const apiKey: AuthStrategy = {
    name: 'users-api-key',
    authenticate() { throw new Error('A privileged API key must never run in MFA mode') },
  }
  const payload = { authStrategies: [apiKey, localSession] } as Payload
  mfa.onInit(payload)
  assert.deepEqual(payload.authStrategies.map(({ name }) => name), ['local-jwt'])
  const authenticate = payload.authStrategies[0].authenticate
  const sign = async (overrides: Record<string, unknown> = {}) =>
    new SignJWT({
      iss: issuer, aud: [audience], sub: 'editor-fixture', type: 'app',
      exp: Math.floor(Date.now() / 1000) + 1800, iat: Math.floor(Date.now() / 1000),
      email: email.toUpperCase(), amr: ['pwd', 'mfa'], ...overrides,
    }).setProtectedHeader({ alg: 'RS256', kid: 'access-fixture' }).sign(privateKey)
  const assertion = await sign()
  const headers = (jwt?: string, authorization = 'JWT fixture') => {
    const result = new Headers({ authorization, 'cf-access-authenticated-user-email': email })
    if (jwt) result.set('cf-access-jwt-assertion', jwt)
    return result
  }
  const login = (requestHeaders: Headers) => mfa.beforeLogin({
    user: editor, req: { headers: requestHeaders, t: (key: string) => key },
  } as unknown as Parameters<typeof mfa.beforeLogin>[0])
  const invalid = [
    undefined, 'forged',
    assertion.slice(0, assertion.lastIndexOf('.') + 1) + 'a'.repeat(342),
    await sign({ amr: ['pwd'] }),
    await sign({ email: 'another@example.invalid' }),
    await sign({ aud: ['another-application'] }),
    await sign({ iss: 'https://other.cloudflareaccess.com' }),
    await sign({ type: 'org' }),
    await sign({ type: 'app', email: undefined }),
    await sign({ exp: 1 }),
    await sign({ exp: undefined }),
    await sign({ nbf: Math.floor(Date.now() / 1000) + 1800 }),
  ]
  for (const value of invalid) {
    const requestHeaders = headers(value)
    await assert.rejects(async () => login(requestHeaders), Forbidden)
    assert.equal((await authenticate({ headers: requestHeaders, payload })).user, null)
  }
  assert.equal((await authenticate({ headers: headers('forged'), payload, isGraphQL: true })).user, null)
  assert.equal(sessionChecks, 1, 'only a valid MFA assertion belonging to a different editor reached session validation')
  assert.equal(await login(headers(assertion)), editor)
  assert.equal((await authenticate({ headers: headers(assertion), payload })).user, editor)
  assert.equal((await authenticate({ headers: headers(assertion, 'users API-Key fixture'), payload })).user, null)
})
