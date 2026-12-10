#!/usr/bin/env node
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { report, runSteps } from './steps.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

report({
  type: 'plan',
  steps: [
    'Fetching changes',
    'Updating your clone',
    'Installing dependencies',
    'Building Treeport',
    'Restarting'
  ]
})

const head = () =>
  spawnSync('git', ['log', '-1', '--format=%h %s'], {
    cwd: root,
    encoding: 'utf8'
  }).stdout.trim()

let status = runSteps(root, [['Fetching changes', 'git', ['fetch']]])

const divergence = spawnSync(
  'git',
  ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'],
  { cwd: root, encoding: 'utf8' }
)

const [local, remote] = divergence.stdout.trim().split(/\s+/).map(Number)

if (status === 0 && local > 0 && remote > 0) {
  console.error(
    `\nYour clone has ${local} commit${local === 1 ? '' : 's'} your fork doesn't, and your fork has ${remote} new commit${remote === 1 ? '' : 's'}. Ask your coding agent to merge them, then run treeport update again.`
  )
  report({ type: 'diverged', local, remote })
  status = 1
}

if (status === 0 && remote === 0) {
  const current = head()
  console.log(`Treeport is already up to date at ${current}`)
  report({ type: 'up-to-date', head: current })
  process.exit(0)
}

if (status === 0) {
  status = runSteps(root, [
    ['Updating your clone', 'git', ['merge', '--ff-only', '@{upstream}']],
    ['Installing dependencies', 'pnpm', ['install', '--frozen-lockfile']],
    ['Building Treeport', 'pnpm', ['build:server']]
  ])
}

if (status !== 0) {
  console.error('\nUpdate stopped. The running Treeport was left untouched.')
  process.exit(status)
}

const current = head()

console.log(`Treeport is at ${current}`)

report({ type: 'updated', commits: remote, head: current })

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost'])

function formatUrlHost(host) {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
}

function isLoopbackUrl(value) {
  try {
    const parsed = new URL(value)
    const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')

    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      LOOPBACK_HOSTS.has(hostname)
    )
  } catch {
    return false
  }
}

function healthCandidates() {
  const candidates = []

  const add = (url) => {
    const normalized = url.replace(/\/$/, '')

    if (!candidates.includes(normalized)) {
      candidates.push(normalized)
    }
  }

  const explicitHost =
    process.env.TREEPORT_HOST?.trim() || process.env.HOST?.trim()

  const port =
    process.env.TREEPORT_PORT?.trim() || process.env.PORT?.trim() || '8733'

  if (explicitHost) {
    const normalizedHost = explicitHost.replace(/^\[|\]$/g, '')
    add(`http://${formatUrlHost(normalizedHost)}:${port}`)

    if (normalizedHost.toLowerCase() === 'localhost') {
      add(`http://127.0.0.1:${port}`)
      add(`http://[::1]:${port}`)
    }
  }

  const apiUrl = process.env.TREEPORT_API_URL?.trim()

  if (apiUrl && isLoopbackUrl(apiUrl)) {
    add(apiUrl)
  }

  add(`http://127.0.0.1:${port}`)
  add(`http://[::1]:${port}`)

  return candidates
}

async function fetchHealth() {
  for (const origin of healthCandidates()) {
    const health = await fetch(`${origin}/api/health`, {
      signal: AbortSignal.timeout(2_000)
    })
      .then((response) => (response.ok ? response.json() : null))
      .catch(() => null)

    if (health) {
      return health
    }
  }

  const fallbackPid = Number.parseInt(
    process.env.TREEPORT_UPDATE_PID?.trim() || '',
    10
  )

  const fallbackMethod = process.env.TREEPORT_UPDATE_INSTALLATION_METHOD?.trim()

  if (Number.isInteger(fallbackPid) && fallbackPid > 0 && fallbackMethod) {
    return { pid: fallbackPid, installationMethod: fallbackMethod }
  }

  return null
}

const health = await fetchHealth()

if (health?.installationMethod === 'pm2') {
  const restartEnv = { ...process.env }
  delete restartEnv.TREEPORT_PROGRESS
  delete restartEnv.TREEPORT_UPDATE_PID
  delete restartEnv.TREEPORT_UPDATE_INSTALLATION_METHOD

  process.exit(
    runSteps(root, [
      [
        'Restarting',
        'pnpm',
        ['pm2', 'restart', 'ecosystem.config.cjs'],
        { env: restartEnv }
      ]
    ])
  )
}

if (health?.installationMethod === 'desktop-app') {
  report({ type: 'step', label: 'Restarting' })

  if (Number.isInteger(health.pid)) {
    try {
      process.kill(health.pid, 'SIGTERM')
    } catch {
      // EXTERNAL: The server may have exited between health check and SIGTERM.
    }
  }

  console.log(
    'Restarting through the Treeport app. Open Treeport if it is closed.'
  )
} else if (health) {
  console.log(
    'Restart Treeport to apply: pnpm pm2 restart ecosystem.config.cjs under pm2, or restart pnpm start.'
  )
} else {
  console.log('Treeport is not running. Start it to apply.')
}
