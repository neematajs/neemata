import { spawn } from 'node:child_process'
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import { describe, expect, it, onTestFinished } from 'vitest'

import type { SpawnedNeem } from './support/e2e.ts'
import { createTempDir } from '../support/temp.ts'
import {
  expectFile,
  readRuntimeEvents,
  spawnNode,
  waitFor,
} from './support/e2e.ts'

type WorkspacePackage = 'common' | 'neem'
const implementation = 'neem'

type CommandResult = {
  code: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
}

const e2eDir = import.meta.dirname
const neemPackageDir = resolve(e2eDir, '../..')
const workspaceRoot = resolve(neemPackageDir, '../..')
const consumerFixtureDir = resolve(e2eDir, 'fixtures/consumer')

const stagedPackages: readonly WorkspacePackage[] = ['common', 'neem']

const internalPackageDirs = new Map<string, WorkspacePackage>([
  ['@nmtjs/common', 'common'],
  ['@nmtjs/neem', 'neem'],
])

describe('Neem package consumer smoke', () => {
  it('typechecks NodeNext imports, builds, and starts through the package boundary', async () => {
    const fixture = await createConsumerFixture()

    await installConsumer(fixture.consumerDir)

    // Exercise the installed bin through pnpm, where Node.js also parses command arguments.
    await expect(
      runPnpm(
        ['exec', implementation, 'dev', '--env-files=missing.env'],
        fixture.consumerDir,
        30_000,
      ),
    ).rejects.toThrow(
      /MISSING_ENV_FILE|Unable to load environment file \[missing.env\]/,
    )

    const installedPackageJson = JSON.parse(
      await readFile(
        resolve(
          fixture.consumerDir,
          `node_modules/@nmtjs/${implementation}/package.json`,
        ),
        'utf8',
      ),
    ) as { exports: { '.': { types: string } } }

    expect(installedPackageJson.exports['.'].types).toMatch(
      /^\.\/dist\/.*\.d\.ts$/,
    )
    await expectFile(
      resolve(
        fixture.consumerDir,
        `node_modules/@nmtjs/${implementation}`,
        installedPackageJson.exports['.'].types,
      ),
    )
    await expectFile(
      resolve(
        fixture.consumerDir,
        `node_modules/@nmtjs/${implementation}/dist/infra/meta.json`,
      ),
    )

    await runPnpm(['run', 'typecheck'], fixture.consumerDir, 90_000)
    await runPnpm(['run', 'build'], fixture.consumerDir, 90_000)
    await expectFile(resolve(fixture.consumerDir, 'dist/start.js'))

    // Confirm the installed build copied the packaged prebuilt infra rather
    // than falling back to Rolldown.
    const packagedWorkerMap = await readFile(
      resolve(
        fixture.consumerDir,
        `node_modules/@nmtjs/${implementation}/dist/infra/worker-entry.js.map`,
      ),
      'utf8',
    )
    const emittedWorkerMap = await readFile(
      resolve(fixture.consumerDir, 'dist/runtime/worker-entry.js.map'),
      'utf8',
    )
    expect(emittedWorkerMap).toBe(packagedWorkerMap)

    const node = spawnNode([resolve(fixture.consumerDir, 'dist/start.js')], {
      cwd: fixture.consumerDir,
      env: { NEEM_PACKAGING_EVENTS_FILE: fixture.eventsFile },
    })

    const events = await waitFor(
      async () => {
        const current = await readRuntimeEvents(fixture.eventsFile)
        return current.some(
          (event) =>
            event.event === 'start' && event.message === 'packaging-smoke',
        )
          ? current
          : false
      },
      30_000,
      () => formatSpawnedOutput(node),
    )

    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ event: 'start', message: 'packaging-smoke' }),
      ]),
    )

    await node.stop()

    // Preview resolves its build process entry inside the installed package.
    const previewEvents = `${fixture.eventsFile}.preview`
    const preview = spawnNode(
      [
        resolve(fixture.consumerDir, 'node_modules/@nmtjs/neem/bin/neem.js'),
        'preview',
        '--config',
        'neem.config.ts',
      ],
      {
        cwd: fixture.consumerDir,
        env: { NEEM_PACKAGING_EVENTS_FILE: previewEvents },
      },
    )
    await waitFor(
      async () =>
        (await readRuntimeEvents(previewEvents)).some(
          (event) =>
            event.event === 'start' && event.message === 'packaging-smoke',
        ),
      60_000,
      () => formatSpawnedOutput(preview),
    )
    await expectFile(
      resolve(
        fixture.consumerDir,
        '.neem/preview/neem.config/neem.manifest.json',
      ),
    )
    expect(await preview.stop()).toEqual({ code: 0, signal: null })
  }, 180_000)
})

async function createConsumerFixture(): Promise<{
  consumerDir: string
  eventsFile: string
}> {
  const rootDir = await createTempDir('neem-packaging-')

  const consumerDir = resolve(rootDir, 'consumer')
  const packagesDir = resolve(rootDir, 'packages')
  await cp(consumerFixtureDir, consumerDir, { recursive: true })
  await provideEffectPeers(consumerDir)
  await stagePublishedPackages(packagesDir)

  return { consumerDir, eventsFile: resolve(rootDir, 'events.jsonl') }
}

// The consumer owns Neem's Effect peers. It takes the versions the workspace
// builds the prebuilt infra with, so the install exercises the prebuilt path.
async function provideEffectPeers(consumerDir: string): Promise<void> {
  const neemManifest = JSON.parse(
    await readFile(resolve(neemPackageDir, 'package.json'), 'utf8'),
  ) as PackageJson
  const consumerManifestPath = resolve(consumerDir, 'package.json')
  const consumerManifest = JSON.parse(
    await readFile(consumerManifestPath, 'utf8'),
  ) as PackageJson
  for (const name of ['effect', '@effect/platform-node']) {
    const version = neemManifest.devDependencies?.[name]
    if (!version)
      throw new Error(`${name} is missing from Neem devDependencies`)
    consumerManifest.dependencies = {
      ...consumerManifest.dependencies,
      [name]: version,
    }
  }
  await writeFile(
    consumerManifestPath,
    `${JSON.stringify(consumerManifest, null, 2)}\n`,
  )
}

async function stagePublishedPackages(packagesDir: string): Promise<void> {
  await mkdir(packagesDir, { recursive: true })
  const catalog = await readWorkspaceCatalog()

  await Promise.all(
    stagedPackages.map(async (packageName) => {
      const sourceDir = resolve(workspaceRoot, 'packages', packageName)
      const packageDir = resolve(packagesDir, packageName)

      await mkdir(packageDir, { recursive: true })
      await cp(resolve(sourceDir, 'dist'), resolve(packageDir, 'dist'), {
        recursive: true,
      })
      if (packageName === 'neem') {
        // Published beside dist through package.json `files`.
        for (const dir of ['bin', 'lib']) {
          await cp(resolve(sourceDir, dir), resolve(packageDir, dir), {
            recursive: true,
          })
        }
      }

      const manifest = JSON.parse(
        await readFile(resolve(sourceDir, 'package.json'), 'utf8'),
      ) as PackageJson

      await writeFile(
        resolve(packageDir, 'package.json'),
        `${JSON.stringify(toPublishedManifest(manifest, catalog), null, 2)}\n`,
      )
    }),
  )
}

// The workspace has no YAML parser, and the default catalog is a flat
// `name: spec` map, so reading just that block keeps specs in sync with pnpm.
async function readWorkspaceCatalog(): Promise<Map<string, string>> {
  const workspace = await readFile(
    resolve(workspaceRoot, 'pnpm-workspace.yaml'),
    'utf8',
  )
  const block = /^catalog:\n((?:[ \t]+.*\n)*)/m.exec(workspace)?.[1] ?? ''

  return new Map(
    block
      .split('\n')
      .map((line) => /^\s+'?([^':]+)'?:\s*'?([^'\s]+)'?/.exec(line))
      .filter((match) => match !== null)
      .map(([, name, spec]) => [name, spec]),
  )
}

function toPublishedManifest(
  manifest: PackageJson,
  catalog: Map<string, string>,
): PackageJson {
  // `pnpm --dir packages/neem pack` currently fails with
  // `[ERR_PNPM_PACKAGE_VERSION_NOT_FOUND] Package version is not defined in the package.json.`
  // This temp manifest mirrors the published boundary by applying publishConfig
  // exports to the already built package and rewriting monorepo-only specs.
  const published: PackageJson = {
    ...manifest,
    version: manifest.version ?? '0.0.0',
    exports: manifest.publishConfig?.exports ?? manifest.exports,
    dependencies: rewriteDependencies(
      manifest.dependencies,
      'dependencies',
      catalog,
    ),
    peerDependencies: rewriteDependencies(
      manifest.peerDependencies,
      'peerDependencies',
      catalog,
    ),
  }

  delete published.devDependencies
  delete published.files
  delete published.publishConfig
  delete published.scripts

  return published
}

function rewriteDependencies(
  dependencies: Record<string, string> | undefined,
  kind: 'dependencies' | 'peerDependencies',
  catalog: Map<string, string>,
): Record<string, string> | undefined {
  if (!dependencies) return undefined

  return Object.fromEntries(
    Object.entries(dependencies).map(([name, spec]) => {
      if (spec.startsWith('workspace:')) {
        const packageDir = internalPackageDirs.get(name)
        const rewritten =
          kind === 'dependencies' && packageDir
            ? `file:../${packageDir}`
            : '0.0.0'
        return [name, rewritten]
      }

      if (spec === 'catalog:') {
        const catalogSpec = catalog.get(name)
        if (!catalogSpec) throw new Error(`${name} is missing from the catalog`)
        return [name, catalogSpec]
      }

      return [name, spec]
    }),
  )
}

async function installConsumer(consumerDir: string): Promise<void> {
  await runPnpm(
    [
      'install',
      '--prefer-offline',
      '--ignore-scripts',
      '--lockfile=false',
      '--config.auto-install-peers=false',
    ],
    consumerDir,
    90_000,
  )
}

async function runPnpm(
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
): Promise<CommandResult> {
  return await runCommand('pnpm', args, { cwd, timeoutMs })
}

async function runCommand(
  command: string,
  args: readonly string[],
  options: { cwd: string; timeoutMs: number },
): Promise<CommandResult> {
  const result = await spawnCommand(command, args, options)
  if (result.code !== 0) {
    throw new Error(
      [
        `${command} ${args.join(' ')} failed with code ${result.code} and signal ${result.signal}`,
        `stdout:\n${result.stdout}`,
        `stderr:\n${result.stderr}`,
      ].join('\n'),
    )
  }
  return result
}

function spawnCommand(
  command: string,
  args: readonly string[],
  options: { cwd: string; timeoutMs: number },
): Promise<CommandResult> {
  return new Promise((resolveCommand, reject) => {
    let stdout = ''
    let stderr = ''
    let settled = false

    const child = spawn(command, args, {
      cwd: options.cwd,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const closed = new Promise<void>((resolveClosed) => {
      child.once('close', () => resolveClosed())
    })

    const timeout = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGKILL')
      reject(
        new Error(
          [
            `${command} ${args.join(' ')} timed out after ${options.timeoutMs}ms`,
            `stdout:\n${stdout}`,
            `stderr:\n${stderr}`,
          ].join('\n'),
        ),
      )
    }, options.timeoutMs)

    // A command timeout rejects before the child has necessarily exited.
    // Wait for its handles to close before the fixture directory is removed.
    onTestFinished(async () => {
      clearTimeout(timeout)
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL')
      }
      await closed
    })

    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.once('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      reject(error)
    })
    child.once('exit', (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      resolveCommand({ code, signal, stdout, stderr })
    })
  })
}

function formatSpawnedOutput(neem: SpawnedNeem): string {
  return [`stdout:\n${neem.stdout()}`, `stderr:\n${neem.stderr()}`].join('\n')
}

type PackageJson = {
  [key: string]: unknown
  exports?: unknown
  publishConfig?: { exports?: unknown }
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  files?: readonly string[]
  scripts?: Record<string, string>
}
