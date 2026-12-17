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

import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'scripts/**/*.test.mjs'],
    coverage: {
      provider: 'v8',
      // See packages/web/vitest.config.ts — `lcov` is not a vitest default and
      // SonarQube and Circle's CI coverage merge both read it.
      // `projectRoot` keeps `SF:` paths workspace-relative so the merged
      // report is unambiguous — see packages/web/vitest.config.ts.
      reporter: ['text', ['lcov', { projectRoot: '../..' }]],
      // check-preview.mjs is the only boundary between src/preview and a
      // public release, so its own coverage counts like product code.
      include: ['src/**/*.ts', 'scripts/check-preview.mjs'],
      exclude: ['src/**/*.test.ts'],
    },
  },
})
