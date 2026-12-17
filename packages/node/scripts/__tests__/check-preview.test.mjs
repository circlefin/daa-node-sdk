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

// Self-test for check-preview.mjs. This package has no src/preview/ of its
// own, so `check:pack` in CI only ever takes the "nothing to check" branch;
// these tests build a throwaway package that has one.

import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { checkPreview } from '../check-preview.mjs'

const PUBLIC_INDEX = `
export const DAA_ENVIRONMENTS = ['sandbox', 'production'] as const
export type Operation = 'TRANSFER' | 'WITHDRAWAL'
export interface OpenChallengeRequest { operation: Operation; clientEntityId: string }
export const openChallenge = (request: OpenChallengeRequest): OpenChallengeRequest => request
`

const PREVIEW_INDEX = `
import type { OpenChallengeRequest } from '../index.js'
export const PREVIEW_OPERATIONS = { FOO_ACCOUNT: 'FOO_ACCOUNT' } as const
export const PREVIEW_ERROR_CODES = { PREVIEW_FIELD_REQUIRED: 990071 } as const
export type PreviewOperation = 'FOO_ACCOUNT' | 'BAR_ACCOUNT' | 'TRANSFER'
export interface PreviewRequest extends OpenChallengeRequest { previewField: 1; lane: 'abc'; credential: string }
export enum PreviewLane { Foo = 'FOO_LANE' }
export class PreviewClient {
  static createPreviewClient(): PreviewClient { return new PreviewClient() }
  enrollPreviewThing(): void {}
}
export const PREVIEW_LIST = ['one'] as const
export interface PreviewOptions { signal?: AbortSignal; endpoint?: URL; nested?: { optionalPreviewMember: string } }
`

// Real `@types/node`, so a fixture can see `AbortSignal` and `URL` the way
// this package does: declared in a dependency, not in TypeScript's `lib`.
// Only the test that needs it loads it. It makes every program several times
// larger, and with it in every fixture this file outran vitest's 5s timeout
// on CI. Without it, `AbortSignal` and `URL` resolve to nothing and add no
// members.
const TYPE_ROOTS = fileURLToPath(new URL('../../node_modules/@types', import.meta.url))

let roots = []
afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
  roots = []
})

// <root>/README.md plus <root>/packages/pkg/, matching the real layout the
// script reads the root README from. `nodeTypes` loads `@types/node`.
const makePackage = (files, { nodeTypes = false } = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'check-preview-'))
  roots.push(root)
  const pkg = join(root, 'packages', 'pkg')
  const all = {
    '../../README.md': '# Root\n',
    'README.md': '# Package\n',
    'package.json': JSON.stringify({ name: '@example/pkg', type: 'module' }),
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        module: 'nodenext',
        moduleResolution: 'nodenext',
        target: 'ES2022',
        lib: ['ES2022'],
        strict: true,
        types: nodeTypes ? ['node'] : [],
        ...(nodeTypes ? { typeRoots: [TYPE_ROOTS] } : {}),
        noEmit: true,
      },
      include: ['src/**/*'],
    }),
    'src/index.ts': PUBLIC_INDEX,
    'src/preview/index.ts': PREVIEW_INDEX,
    ...files,
  }
  for (const [path, content] of Object.entries(all)) {
    if (content === undefined) continue
    const file = join(pkg, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
  }
  return pkg
}

describe('checkPreview', () => {
  it('has nothing to check without src/preview/index.ts', () => {
    expect(checkPreview(makePackage({ 'src/preview/index.ts': undefined }))).toBeNull()
    expect(
      checkPreview(
        makePackage({ 'src/preview/index.ts': undefined, 'src/preview/README.md': 'x' }),
      ),
    ).toBeNull()
  })

  it('passes a package whose public side neither imports nor names preview', () => {
    const result = checkPreview(
      makePackage({ 'README.md': 'Call openChallenge with TRANSFER or WITHDRAWAL.\n' }),
    )
    expect(result?.problems).toEqual([])
    expect(result?.summary).toMatch(/preview-only names absent from 3 shipped files$/)
  })

  it('fails a public file that imports preview, statically or dynamically', () => {
    const result = checkPreview(
      makePackage({
        'src/client.ts': "export { PreviewClient } from './preview/index.js'\n",
        'src/__tests__/client.test.ts': "await import('../preview/index.js')\n",
      }),
    )
    expect(result?.problems).toEqual(
      expect.arrayContaining([
        "src/client.ts imports './preview/index.js', which is under src/preview",
        "src/__tests__/client.test.ts imports '../preview/index.js', which is under src/preview",
      ]),
    )
  })

  it.each([
    ['an export name', 'PREVIEW_ERROR_CODES'],
    ['a property name', 'previewField'],
    ['a string-literal union member', 'BAR_ACCOUNT'],
    ['an as-const string value', 'FOO_ACCOUNT'],
    ['an as-const number value', '990071'],
    ['an enum member name', 'Foo'],
    ['an enum member value', 'FOO_LANE'],
    ['a class instance method', 'enrollPreviewThing'],
    ['a class static method', 'createPreviewClient'],
    ['a member of an optional field', 'optionalPreviewMember'],
  ])('fails a shipped README that names %s', (_kind, name) => {
    const result = checkPreview(makePackage({ '../../README.md': `See ${name} here.\n` }))
    expect(result?.problems).toEqual([
      `../../README.md:1 names '${name}', which only src/preview exports`,
    ])
  })

  it('fails public source that names a preview-only value', () => {
    const result = checkPreview(makePackage({ 'src/codes.ts': 'export const X = 990071\n' }))
    expect(result?.problems).toEqual([
      "src/codes.ts:1 names '990071', which only src/preview exports",
    ])
  })

  it.each([
    ['the manifest scope', "import '@example/pkg/preview'", '@example/pkg/preview'],
    ['another scope', "import '@internal-scope/pkg/preview'", '@internal-scope/pkg/preview'],
    ['no scope', 'see pkg/preview for more', 'pkg/preview'],
  ])('fails a README that names the preview subpath under %s', (_kind, line, named) => {
    const result = checkPreview(makePackage({ 'README.md': `${line}\n` }))
    expect(result?.problems).toEqual([`README.md:1 names ${named}`])
  })

  it('does not take another package for the preview subpath', () => {
    const result = checkPreview(
      makePackage({ 'README.md': "import '@example/other-pkg/preview' and my.pkg/preview\n" }),
    )
    expect(result?.problems).toEqual([])
  })

  it('ignores names public also has, lib members, short literals and plain-word members', () => {
    const result = checkPreview(
      makePackage({
        'README.md': [
          'TRANSFER operation clientEntityId', // shared with public
          'sort fill map length toFixed', // lib members of exported arrays/literals
          'version 1, abc, one', // literals under the length/size floor
          'prototype',
          'the credential and lane fields', // single lowercase-word member names
        ].join('\n'),
      }),
    )
    expect(result?.problems).toEqual([])
  })

  it('ignores members of types declared in a dependency', { timeout: 30_000 }, () => {
    const result = checkPreview(
      makePackage(
        { 'README.md': 'reason aborted throwIfAborted origin host searchParams\n' },
        { nodeTypes: true },
      ),
    )
    expect(result?.problems).toEqual([])
  })

  it('checks the root CONTRIBUTING and SECURITY the mirror publishes', () => {
    const result = checkPreview(
      makePackage({
        '../../CONTRIBUTING.md': 'Add to PREVIEW_OPERATIONS.\n',
        '../../SECURITY.md': 'Report FOO_LANE issues.\n',
      }),
    )
    expect(result?.problems).toEqual([
      "../../CONTRIBUTING.md:1 names 'PREVIEW_OPERATIONS', which only src/preview exports",
      "../../SECURITY.md:1 names 'FOO_LANE', which only src/preview exports",
    ])
  })

  it('matches whole words only', () => {
    const result = checkPreview(
      makePackage({ 'README.md': 'xBAR_ACCOUNT BAR_ACCOUNTS 9900710 $previewField\n' }),
    )
    expect(result?.problems).toEqual([])
  })

  // The CLI wrapper runs in a child process, which v8 coverage does not see.
  it('exits non-zero from the command line when the boundary is broken', () => {
    const script = fileURLToPath(new URL('../check-preview.mjs', import.meta.url))
    const run = (cwd) => spawnSync(process.execPath, [script], { cwd, encoding: 'utf8' })

    const clean = run(makePackage({}))
    expect(clean.status).toBe(0)
    expect(clean.stdout).toMatch(/^check:preview: \d+ public files do not reach src\/preview/)

    const broken = run(makePackage({ 'README.md': 'See PREVIEW_ERROR_CODES.\n' }))
    expect(broken.status).toBe(1)
    expect(broken.stderr).toContain("README.md:1 names 'PREVIEW_ERROR_CODES'")

    const none = run(makePackage({ 'src/preview/index.ts': undefined }))
    expect(none.status).toBe(0)
    expect(none.stdout).toBe('check:preview: no src/preview/index.ts, nothing to check\n')
  })
})
