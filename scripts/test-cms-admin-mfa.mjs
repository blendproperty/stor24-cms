import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { GRAPHQL_POST } from '@payloadcms/next/routes'
import { EventEmitter } from 'node:events'
import https from 'node:https'
import { syncBuiltinESMExports } from 'node:module'
import { Readable } from 'node:stream'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { getPayload, handleEndpoints } from 'payload'

const db = new URL(process.env.DATABASE_URI)
assert.equal(process.env.CMS_SECURITY_DB_TEST, 'isolated-ci')
assert.ok(['localhost', '127.0.0.1'].includes(db.hostname) && db.pathname.endsWith('_ci'))
assert.ok(process.env.PAYLOAD_SECRET?.startsWith('synthetic-'))

const issuer = 'https://stor24-fixture.cloudflareaccess.com'
const audience = 'a'.repeat(64)
const origin = 'https://studio-fixture.stor24.co.za'
const email = 'mfa-fixture@example.invalid'
const password = 'Synthetic CMS MFA process test only'
const apiKey = randomUUID()
const { publicKey, privateKey } = await generateKeyPair('RS256')
const jwk = { ...await exportJWK(publicKey), alg: 'RS256', kid: 'fixture' }

// Stub the provider's single HTTPS signing-key response. All token validation runs unchanged.
const originalGet = https.get
https.get = (url) => {
  assert.equal(url, issuer + '/cdn-cgi/access/certs')
  const request = new EventEmitter()
  const response = Readable.from([Buffer.from(JSON.stringify({ keys: [jwk] }))])
  response.statusCode = 200
  queueMicrotask(() => request.emit('response', response))
  return request
}
syncBuiltinESMExports()

process.env.CMS_ACCESS_ISSUER = issuer
process.env.CMS_ACCESS_AUDIENCE = audience
process.env.CMS_EDITOR_HOST = new URL(origin).hostname
process.env.NODE_ENV = 'production'
const { default: config } = await import('../src/payload.config.ts')
const payload = await getPayload({ config })
let editor
let published
let draft
try {
  editor = await payload.create({ collection: 'users', data: { email, password, enableAPIKey: true, apiKey } })
  published = await payload.create({ collection: 'posts', data: { title: 'Public MFA fixture', slug: 'mfa-public-fixture', status: 'published' } })
  draft = await payload.create({ collection: 'posts', data: { title: 'Private MFA fixture', slug: 'mfa-private-fixture', status: 'draft' } })
  const sign = async (identity, amr) => new SignJWT({ type: 'app', email: identity, amr })
    .setProtectedHeader({ alg: 'RS256', kid: 'fixture' }).setIssuer(issuer).setAudience(audience)
    .setSubject(identity).setIssuedAt().setExpirationTime('10m').sign(privateKey)
  const proof = await sign(email, ['pwd', 'mfa'])
  const other = await sign('other@example.invalid', ['pwd', 'mfa'])
  const singleFactor = await sign(email, ['pwd'])
  const call = (path, { method = 'GET', assertion, authorization, cookie, data } = {}) => {
    const headers = new Headers({ origin, 'sec-fetch-site': 'same-origin' })
    if (assertion) headers.set('cf-access-jwt-assertion', assertion)
    if (authorization) headers.set('authorization', authorization)
    if (cookie) headers.set('cookie', cookie)
    if (data) headers.set('content-type', 'application/json')
    const request = new Request(origin + path, { method, headers, body: data && JSON.stringify(data) })
    return path === '/api/graphql' ? GRAPHQL_POST(config)(request) : handleEndpoints({ config, request })
  }

  for (const assertion of [undefined, singleFactor, other]) {
    const login = await call('/api/users/login', { method: 'POST', assertion, data: { email, password } })
    assert.equal(login.status, 403)
    assert.equal(login.headers.get('set-cookie'), null)
  }
  const login = await call('/api/users/login', { method: 'POST', assertion: proof, data: { email, password } })
  assert.equal(login.status, 200)
  const { token } = await login.json()
  assert.ok(token)
  const authorization = 'JWT ' + token
  const cookie = login.headers.get('set-cookie').split(';')[0]
  const draftPath = '/api/posts/' + draft.id
  assert.equal((await call('/api/posts/' + published.id)).status, 200)
  for (const auth of [{ authorization }, { cookie }, { authorization, assertion: other }]) {
    assert.equal((await call(draftPath, auth)).status, 404)
    assert.equal((await call(draftPath, { ...auth, method: 'PATCH', data: { title: 'Denied' } })).status, 403)
  }
  const storedEditor = await payload.db.findOne({ collection: 'users', where: { id: { equals: editor.id } } })
  assert.ok(storedEditor?.apiKeyIndex, 'a legacy privileged API key exists in the fixture')
  assert.equal((await call(draftPath, { authorization: 'users API-Key ' + apiKey, assertion: proof })).status, 404)
  assert.equal((await call(draftPath, { cookie, assertion: proof })).status, 200)
  const query = { query: 'query { Post(id: ' + draft.id + ') { title } }' }
  const graphql = (assertion) => call('/api/graphql', { method: 'POST', data: query, cookie, assertion })
  const deniedGraphql = await (await graphql()).json()
  assert.equal(deniedGraphql.data?.Post, null)
  assert.equal(deniedGraphql.errors?.[0]?.extensions?.statusCode, 404)
  const approvedGraphql = await (await graphql(proof)).json()
  assert.equal(approvedGraphql.data?.Post?.title, 'Private MFA fixture')
  const changed = await call(draftPath, { method: 'PATCH', authorization, assertion: proof, data: { title: 'Verified editor saved' } })
  assert.equal(changed.status, 200)
  assert.equal((await changed.json()).doc.title, 'Verified editor saved')
  assert.equal((await call('/api/users/logout', { method: 'POST', cookie, assertion: proof })).status, 200)
  assert.equal((await call(draftPath, { cookie, assertion: proof })).status, 404)
  console.log('CMS MFA REST and GraphQL integration passed: login denial, browser session, API key denial, public read, editor save and logout.')
} finally {
  https.get = originalGet
  syncBuiltinESMExports()
  if (draft) await payload.delete({ collection: 'posts', id: draft.id })
  if (published) await payload.delete({ collection: 'posts', id: published.id })
  if (editor) await payload.delete({ collection: 'users', id: editor.id })
  await payload.destroy()
}
process.exit(0);
