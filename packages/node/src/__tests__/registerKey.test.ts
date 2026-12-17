/**
 * Copyright (c) 2026, Circle Internet Group, Inc. All rights reserved.
 *
 * SPDX-License-Identifier: Apache-2.0
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

// `auth.registerKey`: the relay for the key-registration route, whose body
// names the key type. These tests pin the exact-byte relay, the tolerant
// credential read (against the response bytes the service actually sends),
// the sign-in error codes, and that nothing is logged on the way.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AUTH_HEADERS } from '../auth.js'
import { createDaaClient } from '../client.js'
import type { DaaClient } from '../client.js'
import { DAA_ERROR_CODES, isDaaApiError } from '../errors.js'
import type { DaaRequest, DaaResponse } from '../transport.js'

const BASE = 'https://api.circle.com'
const KEY = 'test-api-key'
const FLOW_JWS = 'eyJhbGciOiJFUzI1NiJ9.eyJkaXNjcmltaW5hdG9yIjoicmVnaXN0ZXJfa2V5In0.Zmxvdw'
const DEVICE_JWS = 'eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJkZXZpY2UifQ.ZGV2aWNl'

// A device-key body in the client's own order and spacing. A parse and
// stringify round trip would change the spacing, the escape, the non-ASCII
// character and the trailing newline.
const BODY =
  '{"type":"deviceKey", "idempotencyKey":"6f0d6c3e-2a5e-4f43-9a51-0d3e7c1b9f20",' +
  '"registrationHandle":"rh_8Jx","registrationCodeVerifier":"dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",' +
  '"deviceKeyPublicKey":"MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE","note":"caf\\u00e9 ✓"}\n'

// Response bytes exactly as the service serializes them: `resolvedAt` is an
// ISO 8601 string with nanosecond precision, and a whole second has no fraction.
const WIRE_RESOLVED_AT = '"2026-10-29T18:04:11.123456789Z"'
const WIRE_ACTIVE =
  '{"data":{"type":"deviceKey","credentialStatus":"active",' +
  '"ownerBindingId":"c3f1e2d4-9a8b-4c7d-8e6f-1a2b3c4d5e6f",' +
  '"credentialId":"7d9e0f1a-2b3c-4d5e-8f6a-7b8c9d0e1f2a",' +
  `"resolvedAt":${WIRE_RESOLVED_AT}}}`
const WIRE_ACTIVE_WHOLE_SECOND = WIRE_ACTIVE.replace(WIRE_RESOLVED_AT, '"2026-10-29T18:04:11Z"')
// The other accepted form: epoch seconds with a nine-digit fraction.
// `1793297051.123456789` is 2026-10-29T18:04:11.123456789Z.
const EPOCH_RESOLVED_AT = '1793297051.123456789'

const ACTIVE = {
  type: 'deviceKey',
  credentialStatus: 'active',
  ownerBindingId: 'c3f1e2d4-9a8b-4c7d-8e6f-1a2b3c4d5e6f',
  credentialId: '7d9e0f1a-2b3c-4d5e-8f6a-7b8c9d0e1f2a',
  resolvedAt: '2026-10-29T18:04:11.123Z',
}

let sent: DaaRequest[]
let next: DaaResponse
let daa: DaaClient

beforeEach(() => {
  sent = []
  next = { status: 200, body: WIRE_ACTIVE }
  daa = createDaaClient({
    environment: 'production',
    apiKey: KEY,
    transport: (request) => {
      sent.push(request)
      return Promise.resolve(next)
    },
  })
})

const both = { registrationFlowAuthorization: FLOW_JWS, deviceAuthorization: DEVICE_JWS }

describe('auth.registerKey request', () => {
  it('posts to the public key-registration path, without the daa segment', async () => {
    await daa.auth.registerKey(BODY, both)
    expect(sent).toHaveLength(1)
    expect(sent[0]?.method).toBe('POST')
    expect(sent[0]?.url).toBe(`${BASE}/v1/accounts/auth/keys`)
  })

  it('sends the body byte for byte', async () => {
    await daa.auth.registerKey(BODY, both)
    expect(sent[0]?.body).toBe(BODY)
    expect(Buffer.from(sent[0]?.body ?? '', 'utf8').equals(Buffer.from(BODY, 'utf8'))).toBe(true)
  })

  it('relays both proofs unchanged, adding only the credential and content headers', async () => {
    await daa.auth.registerKey(BODY, both)
    expect(sent[0]?.headers).toEqual({
      [AUTH_HEADERS.registrationFlowAuthorization]: FLOW_JWS,
      [AUTH_HEADERS.deviceAuthorization]: DEVICE_JWS,
      authorization: `Bearer ${KEY}`,
      accept: 'application/json',
      'content-type': 'application/json',
    })
    expect(AUTH_HEADERS.registrationFlowAuthorization).toBe('X-Registration-Flow-Authorization')
  })

  it('omits the device proof when the client sent none', async () => {
    await daa.auth.registerKey(BODY, { registrationFlowAuthorization: FLOW_JWS })
    expect(sent[0]?.headers[AUTH_HEADERS.registrationFlowAuthorization]).toBe(FLOW_JWS)
    expect(sent[0]?.headers).not.toHaveProperty(AUTH_HEADERS.deviceAuthorization)
  })

  it('sends an identical request for an identical retry', async () => {
    // Circle recognizes a retry by its exact body and proofs, so the SDK must
    // not add anything that varies per call.
    await daa.auth.registerKey(BODY, both)
    await daa.auth.registerKey(BODY, both)
    expect(sent[1]).toEqual(sent[0])
  })

  it('rejects an empty body before sending', async () => {
    await expect(daa.auth.registerKey('', both)).rejects.toThrow(/rawBody/)
    expect(sent).toHaveLength(0)
  })

  it.each([
    ['empty', ''],
    ['two segments', 'a.b'],
    ['whitespace', 'a.b.c d'],
    ['a line break', 'a.b.c\r\nX-Injected: 1'],
  ])('rejects a proof that is %s before sending', async (_name, value) => {
    await expect(
      daa.auth.registerKey(BODY, { registrationFlowAuthorization: value }),
    ).rejects.toThrow(/registrationFlowAuthorization/)
    await expect(
      daa.auth.registerKey(BODY, {
        registrationFlowAuthorization: FLOW_JWS,
        deviceAuthorization: value,
      }),
    ).rejects.toThrow(/deviceAuthorization/)
    expect(sent).toHaveLength(0)
  })
})

describe('auth.registerKey response', () => {
  it('reads the credential from the bytes the service sends', async () => {
    await expect(daa.auth.registerKey(BODY, both)).resolves.toEqual({
      status: 200,
      rawBody: WIRE_ACTIVE,
      credential: ACTIVE,
    })
  })

  it('reads the pending_approval request id and expiry, and leaves the code inputs in rawBody', async () => {
    const body = WIRE_ACTIVE.replace('"active"', '"pending_approval"').replace(
      `"resolvedAt":${WIRE_RESOLVED_AT}`,
      `"resolvedAt":${WIRE_RESOLVED_AT},"requestId":"0b1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e",` +
        '"expiresAt":"2026-10-29T18:14:11.123456789Z","codeSeal":"c2VhbA","codeNonce":"bm9uY2U"',
    )
    next = { status: 200, body }
    const result = await daa.auth.registerKey(BODY, both)
    expect(result.credential).toEqual({
      ...ACTIVE,
      credentialStatus: 'pending_approval',
      requestId: '0b1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e',
      expiresAt: '2026-10-29T18:14:11.123Z',
    })
    expect(result.rawBody).toBe(body)
  })

  it('reads the pending_activation readyAt', async () => {
    next = {
      status: 200,
      body: WIRE_ACTIVE.replace('"active"', '"pending_activation"').replace(
        `"resolvedAt":${WIRE_RESOLVED_AT}`,
        `"resolvedAt":${WIRE_RESOLVED_AT},"readyAt":"2026-10-30T18:04:11Z"`,
      ),
    }
    const { credential } = await daa.auth.registerKey(BODY, both)
    expect(credential).toEqual({
      ...ACTIVE,
      credentialStatus: 'pending_activation',
      readyAt: '2026-10-30T18:04:11.000Z',
    })
  })

  it.each([
    ['a null', 'null', 'null', {}],
    ['an empty', '""', '""', {}],
    ['a non-string', '{"id":1}', '{"at":1}', {}],
    [
      'an unparseable timestamp',
      '"0b1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e"',
      '"tomorrow"',
      { requestId: '0b1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e' },
    ],
  ])('leaves out %s optional member and keeps the rest', async (_name, id, at, kept) => {
    next = {
      status: 200,
      body: WIRE_ACTIVE.replace(
        `"resolvedAt":${WIRE_RESOLVED_AT}`,
        `"resolvedAt":${WIRE_RESOLVED_AT},"requestId":${id},"expiresAt":${at},"readyAt":${at}`,
      ),
    }
    const { credential } = await daa.auth.registerKey(BODY, both)
    expect(credential).toEqual({ ...ACTIVE, ...kept })
  })

  it('normalizes a whole-second timestamp to the same ISO form', async () => {
    next = { status: 200, body: WIRE_ACTIVE_WHOLE_SECOND }
    const { credential } = await daa.auth.registerKey(BODY, both)
    expect(credential?.resolvedAt).toBe('2026-10-29T18:04:11.000Z')
  })

  it.each([
    ['an ISO 8601 string', '"2026-10-29T18:04:11.123Z"'],
    ['an ISO 8601 string with nanoseconds', '"2026-10-29T18:04:11.123456789Z"'],
    ['an ISO 8601 string with an offset', '"2026-10-29T20:04:11.123+02:00"'],
    ['epoch seconds with a nine-digit fraction', EPOCH_RESOLVED_AT],
    ['epoch seconds with a millisecond fraction', '1793297051.123'],
  ])('accepts resolvedAt as %s, in the same ISO form', async (_name, value) => {
    next = { status: 200, body: WIRE_ACTIVE.replace(WIRE_RESOLVED_AT, value) }
    const { credential } = await daa.auth.registerKey(BODY, both)
    expect(credential?.resolvedAt).toBe('2026-10-29T18:04:11.123Z')
  })

  it('keeps every exact millisecond of a numeric timestamp and drops finer digits', async () => {
    for (let ms = 0; ms < 1000; ms++) {
      const fraction = String(ms).padStart(3, '0')
      for (const extra of ['', '999']) {
        next = {
          status: 200,
          body: WIRE_ACTIVE.replace(WIRE_RESOLVED_AT, `1793297051.${fraction}${extra}`),
        }
        const { credential } = await daa.auth.registerKey(BODY, both)
        expect(credential?.resolvedAt).toBe(`2026-10-29T18:04:11.${fraction}Z`)
      }
    }
  })

  it('returns the body exactly as it arrived', async () => {
    const body = WIRE_ACTIVE.replace('{"data"', '{ "data"')
    next = { status: 201, body }
    const result = await daa.auth.registerKey(BODY, both)
    expect(result.status).toBe(201)
    expect(result.rawBody).toBe(body)
  })

  it('returns a status or type it does not know as it arrived, and ignores unknown members', async () => {
    const body = WIRE_ACTIVE.replace('"active"', '"awaiting_something_new"')
      .replace('"deviceKey"', '"newKind"')
      .replace('"resolvedAt"', '"somethingNew":{"nested":true},"resolvedAt"')
    next = { status: 200, body }
    const result = await daa.auth.registerKey(BODY, both)
    expect(result.credential).toEqual({
      ...ACTIVE,
      type: 'newKind',
      credentialStatus: 'awaiting_something_new',
    })
    expect(result.rawBody).toBe(body)
  })

  it.each([
    ['an empty body', ''],
    ['a body that is not JSON', '<html>ok</html>'],
    ['a JSON scalar', '"ok"'],
    ['an unwrapped credential', WIRE_ACTIVE.slice('{"data":'.length, -1)],
    ['a null payload', '{"data":null}'],
    ['an array payload', '{"data":[]}'],
    ['a string payload', '{"data":"ok"}'],
    ['a missing credentialId', WIRE_ACTIVE.replace('"credentialId"', '"otherId"')],
    ['a numeric credentialStatus', WIRE_ACTIVE.replace('"active"', '1')],
    ['an empty type', WIRE_ACTIVE.replace('"deviceKey"', '""')],
    ['a missing resolvedAt', WIRE_ACTIVE.replace('"resolvedAt"', '"otherAt"')],
    ['a null resolvedAt', WIRE_ACTIVE.replace(WIRE_RESOLVED_AT, 'null')],
    ['an unparseable resolvedAt', WIRE_ACTIVE.replace(WIRE_RESOLVED_AT, '"yesterday"')],
    ['an empty resolvedAt', WIRE_ACTIVE.replace(WIRE_RESOLVED_AT, '""')],
    ['an out-of-range resolvedAt', WIRE_ACTIVE.replace(WIRE_RESOLVED_AT, '1e300')],
  ])('returns a 2xx with %s as received, with no credential', async (_name, body) => {
    next = { status: 200, body }
    await expect(daa.auth.registerKey(BODY, both)).resolves.toEqual({
      status: 200,
      rawBody: body,
      credential: undefined,
    })
  })
})

describe('auth.registerKey errors', () => {
  // The sign-in codes both registration routes share, the size limit, and the
  // device-key refusals. The gateway passes each of these through as itself.
  const cases: readonly (readonly [number, keyof typeof DAA_ERROR_CODES, number])[] = [
    [400, 'DEVICE_AUTHORIZATION_INVALID', 420031],
    [401, 'DEVICE_AUTHORIZATION_INVALID', 420031],
    [400, 'INVALID_AUTH_KEY_PUBLIC_KEY', 420033],
    [410, 'LOGIN_REQUEST_EXPIRED', 420035],
    [403, 'DEVICE_AUTHORIZATION_REQUEST_MISMATCH', 420036],
    [403, 'SOCIAL_LOGIN_INVALID', 420037],
    [401, 'SOCIAL_LOGIN_INVALID', 420037],
    [409, 'AUTH_KEY_BINDING_CONFLICT', 420038],
    [409, 'LOGIN_REQUEST_CONSUMED', 420039],
    [413, 'REQUEST_BODY_TOO_LARGE', 420067],
    [429, 'DEVICE_REGISTRATION_LIMIT', 420109],
    [409, 'DEVICE_LIMIT_REACHED', 420110],
    [403, 'DEVICE_DENIED', 420111],
    [409, 'DEVICE_APPROVAL_CONFLICT', 420112],
    [409, 'DEVICE_APPROVAL_UNAVAILABLE', 420113],
    [409, 'DEVICE_APPROVAL_REQUIRED', 420138],
    [409, 'DEVICE_LIFETIME_LIMIT', 420143],
    [503, 'DEVICE_REGISTRATION_BUSY', 420144],
  ]

  it.each(cases)('surfaces %i %s (%i) as DaaApiError', async (status, name, code) => {
    expect(DAA_ERROR_CODES[name]).toBe(code)
    next = { status, body: JSON.stringify({ code, message: 'refused' }) }
    const error: unknown = await daa.auth.registerKey(BODY, both).catch((e: unknown) => e)
    expect(isDaaApiError(error)).toBe(true)
    expect(error).toMatchObject({ status, code, rawBody: next.body })
  })

  it.each([
    [400, 2, 'a malformed body or a member of the other type'],
    [404, -1, 'an entity the route is not enabled for'],
  ])('surfaces %i with code %i (%s)', async (status, code) => {
    next = { status, body: JSON.stringify({ code, message: 'm' }) }
    const error: unknown = await daa.auth.registerKey(BODY, both).catch((e: unknown) => e)
    expect(error).toMatchObject({ status, code })
  })

  it('surfaces a 500 with no code', async () => {
    next = { status: 500, body: '<html>bad gateway</html>' }
    const error: unknown = await daa.auth.registerKey(BODY, both).catch((e: unknown) => e)
    expect(error).toMatchObject({ status: 500, code: undefined, rawBody: next.body })
  })

  it('never puts the request body, a proof or the api key in an error message', async () => {
    next = { status: 409, body: '{"code":420039,"message":"already used"}' }
    const error = (await daa.auth.registerKey(BODY, both).catch((e: unknown) => e)) as Error
    for (const secret of [FLOW_JWS, DEVICE_JWS, KEY, 'rh_8Jx', 'dBjftJeZ4CVP']) {
      expect(error.message).not.toContain(secret)
      expect(String(error.stack)).not.toContain(secret)
    }
  })
})

describe('auth.registerKey logging', () => {
  const methods = ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const
  let spies: ReturnType<typeof vi.spyOn>[]

  beforeEach(() => {
    spies = [
      ...methods.map((m) => vi.spyOn(console, m).mockImplementation(() => undefined)),
      vi.spyOn(process.stdout, 'write').mockImplementation(() => true),
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true),
    ]
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('writes nothing on success, an unreadable success, a refusal or a rejected input', async () => {
    await daa.auth.registerKey(BODY, both)
    next = { status: 200, body: 'not json' }
    await daa.auth.registerKey(BODY, both)
    next = { status: 409, body: '{"code":420039,"message":"used"}' }
    await daa.auth.registerKey(BODY, both).catch(() => undefined)
    await daa.auth
      .registerKey(BODY, { registrationFlowAuthorization: 'not-a-jws' })
      .catch(() => undefined)

    for (const spy of spies) expect(spy).not.toHaveBeenCalled()
  })
})
