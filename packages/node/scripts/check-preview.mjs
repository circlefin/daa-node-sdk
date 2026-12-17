#!/usr/bin/env node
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

// Keeps `src/preview/` one-way: it may import the public source, and nothing
// outside it may import it or name what it exports.
//
// `src/preview/` is left out of the public tarball (`files`) and the public
// mirror (`exclude` in .github/sync-node.yml). So the public source has to
// build and test without it, and the published README has to make sense
// without it. Two checks:
//
// 1. Scan the imports of every public file (every tsconfig.json file outside
//    src/preview), resolve each one the way the compiler does, and fail if it
//    lands under src/preview. That covers static, re-exported and dynamic
//    imports, tests included. If no public file imports src/preview directly,
//    nothing reaches it transitively.
// 2. Collect the identifiers src/preview/index.ts exposes: its export names;
//    the members of those exports (properties, class instance and static
//    members, enum members), two levels deep; and the literal values in their
//    types (string-literal unions, enum values, `as const` numbers). Drop the
//    ones the public entry point also exposes. Fail if a remaining one appears
//    as a whole word in a public file, the package README or a root
//    README, CONTRIBUTING or SECURITY that the mirror publishes, or if one of
//    those names the `/preview` subpath under any scope (the public one, or
//    the internal one rc-release.yml publishes under).
//
// Literals shorter than MIN_STRING_LITERAL characters, numbers below
// MIN_NUMBER_LITERAL and members declared in TypeScript's `lib` or in a
// dependency (`AbortSignal`, `URL`) are not collected: `1`, `sort` or `reason`
// would match almost any README. Nor are members whose name is one lowercase
// word (`status`, `credential`): the API sets field names, so they cannot be
// renamed, and the same word is ordinary prose in public doc comments. Export
// names, compound member names (`schemaVersion`) and literal values are still
// collected.
//
// Prose is not checked: a public README that describes the preview feature
// in plain words is a review question, not a compile error.

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const MIN_STRING_LITERAL = 4
const MIN_NUMBER_LITERAL = 1000
// A member name that is a single lowercase word. See the header comment.
const PLAIN_WORD = /^[a-z]+$/

// Export, then member, then member of a member. Deep enough for an error-code
// table (`CODES.PREVIEW_FAILED: 990071`) or a request type's `operation` union.
const MEMBER_DEPTH = 2

const parseConfig = (packageDir) =>
  ts.getParsedCommandLineOfConfigFile(
    join(packageDir, 'tsconfig.json'),
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (d) => {
        throw new Error(ts.flattenDiagnosticMessageText(d.messageText, '\n'))
      },
    },
  )

// A member declared outside this package: in TypeScript's built-in `lib`
// files or in a dependency (`@types/node`, `undici-types`). A preview field
// typed `AbortSignal` must not make `reason` or `aborted` preview-only names.
const declaredElsewhere = (program, symbol) =>
  symbol.declarations?.some((d) => {
    const file = d.getSourceFile()
    return program.isSourceFileDefaultLibrary(file) || program.isSourceFileFromExternalLibrary(file)
  }) ?? false

const addLiterals = (names, type) => {
  for (const part of type.isUnion() ? type.types : [type]) {
    if (part.isStringLiteral() && part.value.length >= MIN_STRING_LITERAL) {
      names.add(part.value)
    } else if (part.isNumberLiteral() && Math.abs(part.value) >= MIN_NUMBER_LITERAL) {
      names.add(String(part.value))
    }
  }
}

const addMembers = (context, type, depth) => {
  addLiterals(context.names, type)
  if (depth === 0) return
  // An optional field's type is `T | undefined`, and a union only has the
  // members every part shares. Walk `T`.
  for (const member of context.checker.getNonNullableType(type).getProperties()) {
    // `prototype` is synthesized on every class constructor.
    if (member.name === 'prototype' || declaredElsewhere(context.program, member)) continue
    if (!PLAIN_WORD.test(member.name)) context.names.add(member.name)
    const declaration = member.valueDeclaration ?? member.declarations?.[0]
    if (declaration !== undefined) {
      addMembers(context, context.checker.getTypeOfSymbolAtLocation(member, declaration), depth - 1)
    }
  }
}

const addExport = (context, exported) => {
  const { checker } = context
  context.names.add(exported.name)
  const symbol =
    exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported
  const declaration = symbol.declarations?.[0]
  if (declaration === undefined) return
  // A class or an enum is both a type (instance members, member values) and
  // a value (static members, member names), so it takes both branches.
  if (symbol.flags & ts.SymbolFlags.Type) {
    addMembers(context, checker.getDeclaredTypeOfSymbol(symbol), MEMBER_DEPTH)
  }
  if (symbol.flags & ts.SymbolFlags.Value) {
    addMembers(context, checker.getTypeOfSymbolAtLocation(symbol, declaration), MEMBER_DEPTH)
  }
}

// Every identifier `entry` exposes, as described in check 2 above.
const exposedNames = (entry, options) => {
  const program = ts.createProgram([entry], options)
  const context = { program, checker: program.getTypeChecker(), names: new Set() }
  const module = context.checker.getSymbolAtLocation(program.getSourceFile(entry))
  for (const exported of context.checker.getExportsOfModule(module)) addExport(context, exported)
  return context.names
}

const escapeRegExp = (text) => text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)

// Check 1: public files that import something under src/preview.
const importProblems = (packageDir, config, publicFiles, inPreview) => {
  const problems = []
  for (const file of publicFiles) {
    for (const { fileName: spec } of ts.preProcessFile(readFileSync(file, 'utf8')).importedFiles) {
      const target = ts.resolveModuleName(spec, file, config.options, ts.sys).resolvedModule
      if (target !== undefined && inPreview(target.resolvedFileName)) {
        problems.push(`${relative(packageDir, file)} imports '${spec}', which is under src/preview`)
      }
    }
  }
  return problems
}

// Check 2: lines in `files` that name the subpath or a preview-only name.
const nameProblems = (packageDir, files, previewOnly) => {
  const packageName = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')).name
  // The unscoped name, so the subpath is caught under any scope. Internal
  // builds publish under a different scope than the manifest's, and that
  // internal import path is the one most likely to be pasted into a README.
  const bareName = packageName.split('/').pop()
  const subpath = new RegExp(
    String.raw`(?<![\w.@/-])(?:@[\w.-]+/)?${escapeRegExp(bareName)}/preview(?![\w-])`,
  )
  const patterns = previewOnly.map((name) => ({
    name,
    pattern: new RegExp(String.raw`(?<![\w$])${escapeRegExp(name)}(?![\w$])`),
  }))
  const problems = []
  for (const file of files) {
    for (const [i, line] of readFileSync(file, 'utf8').split('\n').entries()) {
      const where = `${relative(packageDir, file)}:${String(i + 1)}`
      const subpathMatch = subpath.exec(line)
      if (subpathMatch !== null) problems.push(`${where} names ${subpathMatch[0]}`)
      const named = patterns.filter(({ pattern }) => pattern.test(line))
      for (const { name } of named) {
        problems.push(`${where} names '${name}', which only src/preview exports`)
      }
    }
  }
  return problems
}

// Documents the public mirror publishes besides the package's own README.
// Optional, so a repo without one still checks.
const ROOT_DOCS = ['README.md', 'CONTRIBUTING.md', 'SECURITY.md']

/**
 * Runs both checks on the package in `packageDir`. Returns `null` when the
 * package has no `src/preview/index.ts`, else the problems found (empty when
 * the boundary holds) and a one-line summary.
 */
export const checkPreview = (packageDir) => {
  const preview = resolve(packageDir, 'src/preview')
  const entry = join(preview, 'index.ts')
  // The entry, not the directory: a directory left without `index.ts` (half
  // way through a launch) has nothing to check, and rc-release.yml keys on
  // the same file.
  if (!existsSync(entry)) return null

  const inPreview = (file) => resolve(file).startsWith(preview + sep)
  const config = parseConfig(packageDir)
  const publicFiles = config.fileNames.filter((f) => !inPreview(f))

  const publicNames = exposedNames(resolve(packageDir, 'src/index.ts'), config.options)
  const previewOnly = [...exposedNames(entry, config.options)].filter((n) => !publicNames.has(n))
  const shipped = [
    ...publicFiles.filter((f) => resolve(f).startsWith(resolve(packageDir, 'src') + sep)),
    resolve(packageDir, 'README.md'),
    ...ROOT_DOCS.map((doc) => resolve(packageDir, '../..', doc)).filter((f) => existsSync(f)),
  ]

  return {
    problems: [
      ...importProblems(packageDir, config, publicFiles, inPreview),
      ...nameProblems(packageDir, shipped, previewOnly),
    ],
    summary:
      `${String(publicFiles.length)} public files do not reach src/preview; ` +
      `${String(previewOnly.length)} preview-only names absent from ${String(shipped.length)} shipped files`,
    previewDir: relative(packageDir, dirname(entry)),
  }
}

const runCli = () => {
  const result = checkPreview(process.cwd())
  if (result === null) {
    console.log('check:preview: no src/preview/index.ts, nothing to check')
    return
  }
  if (result.problems.length > 0) {
    console.error(`check:preview: ${String(result.problems.length)} problem(s)\n`)
    for (const p of result.problems) console.error(`  ${p}`)
    console.error(
      `\nsrc/preview is not published. Move the reference into ${result.previewDir}, ` +
        'or launch the feature by moving it out of src/preview (docs/internal-releases.md).',
    )
    process.exitCode = 1
    return
  }
  console.log(`check:preview: ${result.summary}`)
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli()
}
