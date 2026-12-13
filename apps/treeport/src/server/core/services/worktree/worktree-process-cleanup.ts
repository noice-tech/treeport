import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import * as Effect from 'effect/Effect'

export interface WorktreeProcessCleanupOptions {
  readonly platform?: NodeJS.Platform
  readonly graceMs?: number
  readonly killWaitMs?: number
  readonly pollIntervalMs?: number
  readonly selfPid?: number
}

interface ProcessEntry {
  readonly pid: number
  readonly ppid: number
  readonly pgrp: number | null
}

interface WorktreeProcessScan {
  readonly targets: ProcessEntry[]
  readonly protectedPgrps: Set<number>
}

const DEFAULT_GRACE_MS = 1_500
const DEFAULT_KILL_WAIT_MS = 500
const DEFAULT_POLL_INTERVAL_MS = 25

function parseLinuxStat(
  content: string
): { state: string; ppid: number; pgrp: number } | null {
  const closeParen = content.lastIndexOf(')')

  if (closeParen === -1) {
    return null
  }

  const fields = content
    .slice(closeParen + 1)
    .trim()
    .split(/\s+/u)

  const state = fields[0] ?? ''
  const ppid = Number(fields[1])
  const pgrp = Number(fields[2])

  if (!state || !Number.isInteger(ppid) || !Number.isInteger(pgrp)) {
    return null
  }

  return { state, ppid, pgrp }
}

function collectProtectedPids(
  selfPid: number,
  processes: ReadonlyMap<number, ProcessEntry>
) {
  const pids = new Set<number>([1, selfPid])
  const pgrps = new Set<number>()
  let current = selfPid

  while (current > 1) {
    const entry = processes.get(current)

    if (!entry) {
      break
    }

    if (entry.pgrp !== null && entry.pgrp > 0) {
      pgrps.add(entry.pgrp)
    }

    if (entry.ppid <= 1 || pids.has(entry.ppid)) {
      break
    }

    pids.add(entry.ppid)
    current = entry.ppid
  }

  return { pids, pgrps }
}

function expandWithDescendants(
  seeds: ReadonlySet<number>,
  processes: ReadonlyMap<number, ProcessEntry>,
  protectedPids: ReadonlySet<number>
): number[] {
  const children = new Map<number, number[]>()

  for (const entry of processes.values()) {
    const list = children.get(entry.ppid)

    if (list) {
      list.push(entry.pid)
    } else {
      children.set(entry.ppid, [entry.pid])
    }
  }

  const matched = new Set<number>()
  const queue = [...seeds]

  while (queue.length > 0) {
    const pid = queue.pop()!

    if (protectedPids.has(pid) || matched.has(pid)) {
      continue
    }

    matched.add(pid)

    for (const childPid of children.get(pid) ?? []) {
      if (!protectedPids.has(childPid) && !matched.has(childPid)) {
        queue.push(childPid)
      }
    }
  }

  return [...matched]
}

async function findLinuxWorktreeProcesses(
  worktreeId: string,
  selfPid: number
): Promise<{
  readonly targets: ProcessEntry[]
  readonly protectedPgrps: Set<number>
}> {
  let entries: string[]

  try {
    entries = await fs.readdir('/proc')
  } catch {
    return { targets: [], protectedPgrps: new Set() }
  }

  const pids = entries
    .filter((entry) => /^\d+$/u.test(entry))
    .map((entry) => Number(entry))
    .filter((pid) => Number.isSafeInteger(pid) && pid > 1)

  const processes = new Map<number, ProcessEntry>()
  const marker = `TREEPORT_WORKTREE_ID=${worktreeId}`
  const envMatched = new Set<number>()

  await Promise.all(
    pids.map(async (pid) => {
      try {
        const statContent = await fs.readFile(`/proc/${pid}/stat`, 'utf8')
        const parsed = parseLinuxStat(statContent)

        if (!parsed || parsed.state === 'Z') {
          return
        }

        processes.set(pid, { pid, ppid: parsed.ppid, pgrp: parsed.pgrp })
      } catch {}
    })
  )

  const { pids: protectedPids, pgrps: protectedPgrps } = collectProtectedPids(
    selfPid,
    processes
  )

  await Promise.all(
    [...processes.keys()].map(async (pid) => {
      if (protectedPids.has(pid)) {
        return
      }

      try {
        const environ = await fs.readFile(`/proc/${pid}/environ`, 'utf8')

        if (environ.split('\0').includes(marker)) {
          envMatched.add(pid)
        }
      } catch {}
    })
  )

  if (envMatched.size === 0) {
    return { targets: [], protectedPgrps }
  }

  const allPids = expandWithDescendants(envMatched, processes, protectedPids)

  const targets = allPids
    .map((pid) => processes.get(pid))
    .filter((entry): entry is ProcessEntry => entry !== undefined)

  return { targets, protectedPgrps }
}

function execFileAsync(file: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
        timeout: 5_000
      },
      (error, stdout) => {
        if (error) {
          reject(error)

          return
        }

        resolve(stdout)
      }
    )
  })
}

async function findDarwinWorktreeProcesses(
  worktreeId: string,
  selfPid: number
): Promise<{
  readonly targets: ProcessEntry[]
  readonly protectedPgrps: Set<number>
}> {
  let stdout: string

  try {
    stdout = await execFileAsync('ps', [
      'eww',
      '-axo',
      'pid=,ppid=,pgid=,command='
    ])
  } catch {
    return { targets: [], protectedPgrps: new Set() }
  }

  const processes = new Map<number, ProcessEntry>()
  const envMatched = new Set<number>()
  const marker = `TREEPORT_WORKTREE_ID=${worktreeId}`

  for (const line of stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/u.exec(line)

    if (!match) {
      continue
    }

    const pid = Number(match[1])
    const ppid = Number(match[2])
    const pgrp = Number(match[3])
    const commandAndEnv = match[4] ?? ''

    if (!Number.isSafeInteger(pid) || pid <= 1) {
      continue
    }

    processes.set(pid, {
      pid,
      ppid: Number.isSafeInteger(ppid) ? ppid : 0,
      pgrp: Number.isSafeInteger(pgrp) ? pgrp : null
    })

    if (commandAndEnv.split(/\s+/u).includes(marker)) {
      envMatched.add(pid)
    }
  }

  const { pids: protectedPids, pgrps: protectedPgrps } = collectProtectedPids(
    selfPid,
    processes
  )

  if (envMatched.size === 0) {
    return { targets: [], protectedPgrps }
  }

  const allPids = expandWithDescendants(envMatched, processes, protectedPids)

  const targets = allPids
    .map((pid) => processes.get(pid))
    .filter((entry): entry is ProcessEntry => entry !== undefined)

  return { targets, protectedPgrps }
}

async function isPidRunning(
  pid: number,
  platform: NodeJS.Platform
): Promise<boolean> {
  try {
    process.kill(pid, 0)
  } catch (error) {
    // SAFETY: process.kill throws NodeJS.ErrnoException with POSIX errno codes.
    const code = (error as NodeJS.ErrnoException).code

    return code === 'EPERM'
  }

  if (platform === 'linux') {
    try {
      const statContent = await fs.readFile(`/proc/${pid}/stat`, 'utf8')
      const parsed = parseLinuxStat(statContent)

      if (parsed?.state === 'Z') {
        return false
      }
    } catch {
      return false
    }
  }

  return true
}

function sendSignal(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal)
  } catch {}
}

function signalTargets(
  targets: readonly ProcessEntry[],
  protectedPgrps: ReadonlySet<number>,
  signal: NodeJS.Signals
): void {
  const signaledGroups = new Set<number>()

  for (const target of targets) {
    if (
      target.pgrp !== null &&
      target.pgrp === target.pid &&
      !protectedPgrps.has(target.pgrp) &&
      !signaledGroups.has(target.pgrp)
    ) {
      signaledGroups.add(target.pgrp)
      sendSignal(-target.pgrp, signal)
    }
  }

  for (const target of targets) {
    sendSignal(target.pid, signal)
  }
}

async function waitForExit(
  pids: readonly number[],
  timeoutMs: number,
  pollIntervalMs: number,
  platform: NodeJS.Platform
): Promise<number[]> {
  const deadline = Date.now() + timeoutMs

  const filterAlive = async (
    candidates: readonly number[]
  ): Promise<number[]> => {
    const checks = await Promise.all(
      candidates.map(async (pid) =>
        (await isPidRunning(pid, platform)) ? pid : null
      )
    )

    return checks.filter((pid): pid is number => pid !== null)
  }

  let alive = await filterAlive(pids)

  while (alive.length > 0 && Date.now() < deadline) {
    await new Promise((resolve) =>
      setTimeout(
        resolve,
        Math.min(pollIntervalMs, Math.max(1, deadline - Date.now()))
      )
    )
    alive = await filterAlive(alive)
  }

  return alive
}

export async function terminateDetachedWorktreeProcessesAsync(
  worktreeId: string,
  options: WorktreeProcessCleanupOptions = {}
): Promise<number[]> {
  const trimmed = worktreeId.trim()

  if (!trimmed) {
    return []
  }

  const platform = options.platform ?? process.platform
  const selfPid = options.selfPid ?? process.pid
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS
  const killWaitMs = options.killWaitMs ?? DEFAULT_KILL_WAIT_MS
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS

  let find: (() => Promise<WorktreeProcessScan>) | null = null

  if (platform === 'linux') {
    find = () => findLinuxWorktreeProcesses(trimmed, selfPid)
  } else if (platform === 'darwin') {
    find = () => findDarwinWorktreeProcesses(trimmed, selfPid)
  }

  if (!find) {
    return []
  }

  const { targets, protectedPgrps } = await find()

  if (targets.length === 0) {
    return []
  }

  const terminatedPids = new Set(targets.map((target) => target.pid))
  signalTargets(targets, protectedPgrps, 'SIGTERM')

  const survivorsAfterTerm = await waitForExit(
    [...terminatedPids],
    graceMs,
    pollIntervalMs,
    platform
  )

  const followUp = await find()

  for (const target of followUp.targets) {
    terminatedPids.add(target.pid)
  }

  const toKill =
    followUp.targets.length > 0
      ? followUp.targets
      : targets.filter((target) => survivorsAfterTerm.includes(target.pid))

  if (toKill.length > 0) {
    signalTargets(toKill, followUp.protectedPgrps, 'SIGKILL')
    await waitForExit(
      toKill.map((target) => target.pid),
      killWaitMs,
      pollIntervalMs,
      platform
    )
  }

  return [...terminatedPids]
}

export function terminateDetachedWorktreeProcesses(
  worktreeId: string,
  options: WorktreeProcessCleanupOptions = {}
): Effect.Effect<number[]> {
  return Effect.promise(() =>
    terminateDetachedWorktreeProcessesAsync(worktreeId, options)
  )
}
