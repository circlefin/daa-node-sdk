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

/**
 * Request and result types for the login relay routes under
 * `/v1/accounts/auth`.
 *
 * These routes are an **opaque relay**. The browser (or app) builds each request
 * body, your backend forwards it, and what comes back goes to the browser
 * unchanged. This package deliberately does not model the bodies: the second
 * proof on the registration route is a signature over the exact bytes of the
 * body, so a backend that parses and re-serializes it would invalidate the
 * proof, and one that edits it would be changing what the user signed.
 */

/**
 * The headers the device-registration route reads.
 *
 * Both carry a compact JWS over the exact request body. Named here so that a
 * typo in one does not turn into a `401` that does not say "header".
 */
export const AUTH_HEADERS = {
  /** Proof from the ephemeral key the client prepared before the provider login. */
  registrationFlowAuthorization: 'X-Registration-Flow-Authorization',
  /** Proof from the device key being registered. */
  deviceAuthorization: 'X-Device-Authorization',
} as const

/**
 * What a relay call returns: the success status and the response body exactly
 * as it arrived, ready to hand back to the client.
 *
 * Failures are not returned. They throw `DaaApiError`, which carries the same
 * `status` and `rawBody` for the same purpose.
 */
export interface AuthRelayResult {
  readonly status: number
  /** The JSON text of the response, unmodified. */
  readonly rawBody: string
}

export interface RegisterDeviceKeyHeaders {
  /** Value of `X-Registration-Flow-Authorization`, relayed unchanged. */
  readonly registrationFlowAuthorization: string
  /** Value of `X-Device-Authorization`, relayed unchanged. */
  readonly deviceAuthorization?: string | undefined
}

/**
 * The headers the key-registration route reads, relayed by `auth.registerKey`.
 *
 * The same two proofs as {@link RegisterDeviceKeyHeaders}. Which ones a request
 * carries depends on the key type the client wrote into the body. Relay
 * whatever the client sent; Circle refuses a header that does not belong to
 * the body's type.
 */
export type RegisterKeyHeaders = RegisterDeviceKeyHeaders

/**
 * The credential a key registration registered, read from the `data` member of
 * a successful `auth.registerKey` response.
 *
 * `type` and `credentialStatus` are typed `string`, not unions, because Circle
 * can add a value without this SDK being republished. Members this SDK does
 * not know are left out of this object; the relayed `rawBody` still carries
 * them.
 */
export interface KeyCredential {
  /** The key type, echoing the request body's `type`. */
  readonly type: string
  /**
   * `active` when the credential may authorize requests. Treat any other value
   * as registered but not usable yet.
   */
  readonly credentialStatus: string
  /** The Owner the credential is bound to. */
  readonly ownerBindingId: string
  /** The registered credential's id. */
  readonly credentialId: string
  /**
   * When the credential was registered: an ISO 8601 UTC timestamp with
   * millisecond precision, such as `2026-10-29T18:04:11.123Z`.
   *
   * Always this form, whatever form the response used. Circle sends this
   * member as an ISO 8601 string with nanosecond precision
   * (`2026-10-29T18:04:11.123456789Z`); epoch seconds with a fractional part
   * (`1793297051.123456789`) are accepted too. Precision beyond milliseconds is
   * dropped.
   */
  readonly resolvedAt: string
  /**
   * `pending_approval` only: the add-a-device request the new device waits
   * on, for an account that already has a device.
   */
  readonly requestId?: string
  /**
   * `pending_approval` only: when the request expires unless an existing
   * device approves it. Same form as `resolvedAt`.
   */
  readonly expiresAt?: string
  /**
   * `pending_activation` only: when the device's cool-down ends and it may
   * sign. Same form as `resolvedAt`.
   */
  readonly readyAt?: string
}

/**
 * What `auth.registerKey` returns: the relay result, and the credential read
 * from it.
 *
 * `status` and `rawBody` are what to send back to the client, as with every
 * relay call. `credential` is for your own bookkeeping. It is `undefined` when
 * the body does not carry a recognizable credential, which never turns the
 * success into an error: the registration has already been applied.
 */
export interface KeyRegistrationResult extends AuthRelayResult {
  readonly credential: KeyCredential | undefined
}

/**
 * A timestamp member as an ISO 8601 UTC string with millisecond precision.
 *
 * Accepts an ISO 8601 string, which is what Circle sends, and a JSON number of
 * epoch seconds with any fraction (`1793297051.123456789`). Anything else, or a
 * value outside the range a `Date` can hold, is `undefined`.
 *
 * A number is parsed as a double, which at current epochs resolves about a
 * quarter of a microsecond. Digits below the millisecond are dropped, but a
 * fraction within that resolution of the next millisecond (`.000999999`) is
 * already that millisecond once parsed.
 */
export const toIsoTimestamp = (value: unknown): string | undefined => {
  let millis: number
  if (typeof value === 'number') {
    millis = value * 1000
  } else if (typeof value === 'string' && value.length > 0) {
    millis = Date.parse(value)
  } else {
    return undefined
  }
  const date = new Date(millis)
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined
}

/**
 * The `data` member of a successful response, if it is a JSON object.
 *
 * `undefined` for a body that is not JSON, has no `data`, or whose `data` is
 * null, an array or a scalar. Never throws.
 */
export const readDataObject = (rawBody: string): Readonly<Record<string, unknown>> | undefined => {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawBody)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || !('data' in parsed)) return undefined
  const data: unknown = parsed.data
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined
  return data as Readonly<Record<string, unknown>>
}

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined

/**
 * Reads a {@link KeyCredential} from a successful key-registration response.
 *
 * Tolerant by design. A body without a `data` object, or missing one of the
 * required members, yields `undefined` rather than an exception; a
 * `credentialStatus` or `type` this SDK does not know is returned as it
 * arrived; and unknown members are ignored. An optional member that is absent
 * or malformed is left out, without affecting the rest.
 */
export const parseKeyCredential = (rawBody: string): KeyCredential | undefined => {
  const data = readDataObject(rawBody)
  if (data === undefined) return undefined
  const type = nonEmptyString(data.type)
  const credentialStatus = nonEmptyString(data.credentialStatus)
  const ownerBindingId = nonEmptyString(data.ownerBindingId)
  const credentialId = nonEmptyString(data.credentialId)
  const resolvedAt = toIsoTimestamp(data.resolvedAt)
  if (
    type === undefined ||
    credentialStatus === undefined ||
    ownerBindingId === undefined ||
    credentialId === undefined ||
    resolvedAt === undefined
  ) {
    return undefined
  }
  const requestId = nonEmptyString(data.requestId)
  const expiresAt = toIsoTimestamp(data.expiresAt)
  const readyAt = toIsoTimestamp(data.readyAt)
  return {
    type,
    credentialStatus,
    ownerBindingId,
    credentialId,
    resolvedAt,
    ...(requestId === undefined ? {} : { requestId }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(readyAt === undefined ? {} : { readyAt }),
  }
}
