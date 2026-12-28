import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

import { expect, it } from 'vitest'

import {
  createNeemFixture,
  editWorkerFile,
  readRuntimeEvents,
  spawnNeem,
  updateFileAtomically,
  waitForPatchableRuntime,
} from './support/e2e.ts'

async function createWorkspace() {
  const fixture = await createNeemFixture({ config: 'generic-runtime' })
  const workers = resolve(fixture.fixtureDir, 'shared/workers')
  const workspace = resolve(fixture.dir, 'linked')
  const modules = resolve(workspace, 'node_modules')
  // Only the linked workspace can resolve this package by name. A bare
  // external import from the generated worker would fail.
  const dep = resolve(modules, 'dep')
  await mkdir(dep, { recursive: true })
  await writeFile(
    resolve(dep, 'index.mjs'),
    "export const value = typeof __ROLE__ === 'undefined' ? 'external' : __ROLE__",
  )
  await mkdir(resolve(workers, 'node_modules'))
  await symlink(
    workspace,
    resolve(workers, 'node_modules/linked'),
    process.platform === 'win32' ? 'junction' : 'dir',
  )
  const source = resolve(workspace, 'index.mjs')
  await writeFile(
    source,
    `
    import { value } from 'dep/index.mjs'
    export const values = () => [__ROLE__, value, 'first']
  `,
  )
  await updateFileAtomically(
    resolve(workers, 'generic-runtime.ts'),
    (code) =>
      "import { values } from 'linked/index.mjs'\n" +
      code.replace(
        "event: 'runtime-start',",
        "event: 'runtime-start', values: values(),",
      ),
  )
  for (const role of ['api', 'jobs']) {
    const build = {
      dev: role === 'api' ? { externalize: 'installed' } : undefined,
      rolldown: {
        transform: { define: { __ROLE__: JSON.stringify(role) } },
      },
    }
    await updateFileAtomically(
      resolve(dirname(fixture.configFile), role + '.runtime.ts'),
      (code) =>
        code.replace(
          'worker: {',
          'worker: { build: ' + JSON.stringify(build) + ',',
        ),
    )
  }
  const start = (command: string) =>
    spawnNeem(
      [command, '--config', fixture.configFile, '--out-dir', fixture.outDir],
      { env: { NEEM_RUNTIME_EVENTS_FILE: fixture.eventsFile } },
    )
  const starts = async () =>
    (await readRuntimeEvents(fixture.eventsFile))
      .filter((e) => e.event === 'runtime-start')
      .map((e) => e.values)
  return { start, starts, source }
}

it('loads installed JS from the importing workspace and patches its sources per role', async () => {
  const { start, starts, source } = await createWorkspace()
  const neem = start('dev')
  await waitForPatchableRuntime(neem, { threads: 4 })
  expect(await starts()).toEqual(
    expect.arrayContaining([
      ['api', 'external', 'first'],
      ['jobs', 'jobs', 'first'],
    ]),
  )

  await editWorkerFile(neem, source, (s) => s.replace("'first'", "'second'"))
  for (const role of ['api', 'jobs']) {
    await neem.waitForEvent(
      (e) => e.event === 'runtime:patch-applied' && e.runtimeName === role,
      30_000,
    )
  }
  expect(await starts()).toEqual(
    expect.arrayContaining([
      ['api', 'external', 'second'],
      ['jobs', 'jobs', 'second'],
    ]),
  )
  await neem.stop()
})

it('keeps both workers’ dependency transforms in preview', async () => {
  const { start, starts } = await createWorkspace()
  const neem = start('preview')
  await neem.waitForEvent((e) => e.event === 'runtime:ready', 30_000)
  expect(await starts()).toEqual(
    expect.arrayContaining([
      ['api', 'api', 'first'],
      ['jobs', 'jobs', 'first'],
    ]),
  )
  await neem.stop()
})
