#!/usr/bin/env node
import fs from 'node:fs/promises'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import * as Effect from 'effect/Effect'
import type { TerminalLaunchSpec } from './contract.ts'
import { quoteShellArgv } from './program-resume.ts'
import { integrateShellLaunch } from './shell-integration.ts'

const FORWARDED_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const

const launchSpecSchema = z
  .object({
    shell: z.string(),
    command: z.string().nullable(),
    resumeArgv: z.array(z.string()).min(1).optional(),
    afterExit: z.enum(['shell', 'close', 'closeOnSuccess']),
    cwd: z.string(),
    env: z.record(z.string(), z.string()),
    shellIntegrationDir: z.string().optional(),
    setupTasks: z
      .array(
        z
          .object({
            label: z.string(),
            argv: z.array(z.string()),
            cwd: z.string(),
            env: z.record(z.string(), z.string()),
            timeoutMs: z.number()
          })
          .strict()
      )
      .optional(),
    setupError: z.string().optional()
  })
  .strict() satisfies z.ZodType<TerminalLaunchSpec>

interface SignalSource {
  on(signal: NodeJS.Signals, listener: () => void): void
  off(signal: NodeJS.Signals, listener: () => void): void
}

type Writable = Pick<NodeJS.WritableStream, 'write'>

interface LauncherChild {
  kill(signal: NodeJS.Signals): boolean
  once(event: 'error', listener: (error: Error) => void): this
  once(
    event: 'exit',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void
  ): this
}

type SpawnProcess = (
  executable: string,
  args: readonly string[],
  options: {
    cwd: string
    env: NodeJS.ProcessEnv
    stdio: 'inherit'
    shell: false
  }
) => LauncherChild

export interface LauncherDependencies {
  spawnProcess?: SpawnProcess
  stdout?: Writable
  stderr?: Writable
  signalSource?: SignalSource
  resultPath?: string
}

interface ChildResult {
  code: number | null
  signal: NodeJS.Signals | null
  forwardedSignal: NodeJS.Signals | null
  timedOut: boolean
  spawnError: Error | null
}

function safeDiagnostic(value: string): string {
  return [...value]
    .map((character) => {
      const codePoint = character.codePointAt(0) ?? 0

      return codePoint <= 31 || (codePoint >= 127 && codePoint <= 159)
        ? ' '
        : character
    })
    .join('')
    .trim()
}

function safeLabel(label: string): string {
  return safeDiagnostic(label) || 'setup task'
}

function runChild(
  argv: string[],
  options: {
    cwd: string
    env: NodeJS.ProcessEnv
    timeoutMs?: number
    spawnProcess: SpawnProcess
    signalSource: SignalSource
  }
): Effect.Effect<ChildResult> {
  const [executable, ...args] = argv

  if (!executable) {
    return Effect.succeed({
      code: 127,
      signal: null,
      forwardedSignal: null,
      timedOut: false,
      spawnError: new Error('argv is empty')
    })
  }

  return Effect.async<ChildResult>((resume) => {
    let child: LauncherChild

    try {
      child = options.spawnProcess(executable, args, {
        cwd: options.cwd,
        env: options.env,
        stdio: 'inherit',
        shell: false
      })
    } catch (error) {
      resume(
        Effect.succeed({
          code: 127,
          signal: null,
          forwardedSignal: null,
          timedOut: false,
          spawnError: error instanceof Error ? error : new Error(String(error))
        })
      )

      return
    }

    let settled = false
    let timedOut = false
    let forwardedSignal: NodeJS.Signals | null = null
    let timer: NodeJS.Timeout | undefined
    let killTimer: NodeJS.Timeout | undefined

    const forwarders = FORWARDED_SIGNALS.map(
      (signal) =>
        [
          signal,
          () => {
            forwardedSignal ??= signal
            child.kill(signal)
          }
        ] as const
    )

    const finish = (result: ChildResult) => {
      if (settled) {
        return
      }

      settled = true

      if (timer) {
        clearTimeout(timer)
      }

      if (killTimer) {
        clearTimeout(killTimer)
      }

      for (const [signal, forward] of forwarders) {
        options.signalSource.off(signal, forward)
      }

      resume(Effect.succeed(result))
    }

    for (const [signal, forward] of forwarders) {
      options.signalSource.on(signal, forward)
    }

    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true
        child.kill('SIGTERM')
        killTimer = setTimeout(() => child.kill('SIGKILL'), 5_000)
        killTimer.unref?.()
      }, options.timeoutMs)
      timer.unref?.()
    }

    child.once('error', (error) =>
      finish({
        code: 127,
        signal: null,
        forwardedSignal,
        timedOut,
        spawnError: error
      })
    )
    child.once('exit', (code, signal) =>
      finish({ code, signal, forwardedSignal, timedOut, spawnError: null })
    )

    return Effect.async<void>((complete) => {
      if (timer) {
        clearTimeout(timer)
      }

      if (killTimer) {
        clearTimeout(killTimer)
      }

      for (const [signal, forward] of forwarders) {
        options.signalSource.off(signal, forward)
      }

      if (settled) {
        complete(Effect.void)

        return
      }

      const forceTimer = setTimeout(() => child.kill('SIGKILL'), 5_000)

      const onInterruptedExit = () => {
        clearTimeout(forceTimer)
        complete(Effect.void)
      }

      child.once('exit', onInterruptedExit)
      child.kill('SIGTERM')
      forceTimer.unref?.()
    })
  })
}

export function runLaunchSpec(
  spec: TerminalLaunchSpec,
  dependencies: LauncherDependencies = {}
): Effect.Effect<number> {
  return Effect.gen(function* () {
    const spawnProcess = dependencies.spawnProcess ?? spawn
    const stdout = dependencies.stdout ?? process.stdout
    const stderr = dependencies.stderr ?? process.stderr
    const signalSource = dependencies.signalSource ?? process

    if (spec.setupError) {
      stderr.write(
        `[Treeport setup] ${safeDiagnostic(spec.setupError) || 'setup preparation failed'}\n`
      )

      return 1
    }

    for (const task of spec.setupTasks ?? []) {
      const label = safeLabel(task.label)
      stdout.write(`[Treeport setup] ${label}\n`)

      const result = yield* runChild(task.argv, {
        cwd: task.cwd,
        env: { ...process.env, ...spec.env, ...task.env },
        timeoutMs: task.timeoutMs,
        spawnProcess,
        signalSource
      })

      if (result.spawnError) {
        stderr.write(
          `[Treeport setup] ${label} failed: ${safeDiagnostic(result.spawnError.message) || 'spawn error'}\n`
        )

        return 127
      }

      if (result.timedOut) {
        stderr.write(
          `[Treeport setup] ${label} failed: timed out after ${task.timeoutMs}ms\n`
        )

        return 124
      }

      const terminationSignal = result.forwardedSignal ?? result.signal

      if (terminationSignal) {
        stderr.write(
          `[Treeport setup] ${label} failed: terminated by ${terminationSignal}\n`
        )

        return 1
      }

      if (result.code !== 0) {
        stderr.write(
          `[Treeport setup] ${label} failed: exit ${result.code ?? 1}\n`
        )

        return result.code ?? 1
      }

      stdout.write(`[Treeport setup] ${label} complete\n`)
    }

    const command = integrateShellLaunch(
      [spec.shell, '-l'],
      { ...process.env, ...spec.env },
      spec.shellIntegrationDir,
      Boolean(spec.shellIntegrationDir)
    )

    const runCommand =
      spec.resumeArgv && spec.resumeArgv.length > 0
        ? quoteShellArgv(spec.resumeArgv, spec.shell)
        : spec.command

    if (runCommand !== null && command.integrated) {
      command.env = {
        ...command.env,
        TREEPORT_RUN_COMMAND: runCommand,
        TREEPORT_RUN_AFTER: spec.afterExit
      }

      if (dependencies.resultPath) {
        command.env.TREEPORT_RUN_RESULT = dependencies.resultPath
      }
    } else if (runCommand !== null) {
      command.argv = [...command.argv, '-i', '-c', runCommand]
    }

    const result = yield* runChild(command.argv, {
      cwd: spec.cwd,
      env: command.env,
      spawnProcess,
      signalSource
    })

    if (result.spawnError) {
      stderr.write(
        `Treeport launcher: ${safeDiagnostic(result.spawnError.message) || 'spawn error'}\n`
      )
    }

    const resultPath = dependencies.resultPath

    if (resultPath) {
      const exitCode = result.spawnError ? 127 : (result.code ?? 1)

      yield* Effect.promise(async () => {
        const reported = await fs.access(resultPath).then(
          () => true,
          () => false
        )

        if (!reported) {
          // EXTERNAL: Flush before the rename so a system crash cannot keep the
          // result's name with empty contents.
          const file = await fs.open(`${resultPath}.tmp`, 'w', 0o600)
          await file.writeFile(JSON.stringify(exitCode))
          await file.sync()
          await file.close()
          await fs.rename(`${resultPath}.tmp`, resultPath)
        }
      })
    }

    if (result.spawnError) {
      return 127
    }

    if (result.forwardedSignal || result.signal) {
      return 1
    }

    return result.code ?? 1
  })
}

function main(): Effect.Effect<number> {
  const specPath = process.argv[2]

  if (!specPath) {
    return Effect.sync(() => {
      process.stderr.write('Treeport launcher: missing launch spec\n')

      return 127
    })
  }

  return Effect.tryPromise({
    try: () => fs.readFile(specPath, 'utf8'),
    catch: (cause) => cause
  }).pipe(
    Effect.flatMap((source) =>
      Effect.try({
        try: () => launchSpecSchema.parse(JSON.parse(source)),
        catch: (cause) => cause
      })
    ),
    Effect.flatMap((spec) =>
      runLaunchSpec(spec, { resultPath: `${specPath}.result` })
    ),
    Effect.catchAll((error) =>
      Effect.sync(() => {
        process.stderr.write(
          `Treeport launcher: cannot read launch spec: ${error instanceof Error ? error.message : String(error)}\n`
        )

        return 127
      })
    )
  )
}

const invokedPath = process.argv[1]

if (
  invokedPath &&
  path.resolve(invokedPath) === path.resolve(fileURLToPath(import.meta.url))
) {
  void Effect.runPromise(main()).then(
    (exitCode) => process.exit(exitCode),
    (error) => {
      process.stderr.write(
        `Treeport launcher: ${error instanceof Error ? error.message : String(error)}\n`
      )
      process.exit(127)
    }
  )
}
