import fs from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { LocalServerUpdate } from './desktop-contract'
import { runRemoteUpdate } from './remote-update'

const directories: string[] = []
const servers: http.Server[] = []

afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map(
        (server) =>
          new Promise<void>((resolve) => server.close(() => resolve()))
      )
  )
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true }))
  )
})

async function createTempLogPath(): Promise<string> {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), 'treeport-remote-update-')
  )

  directories.push(directory)

  return path.join(directory, 'update-output.log')
}

async function startServer(
  handler: http.RequestListener
): Promise<{ origin: string; server: http.Server }> {
  const server = http.createServer(handler)
  servers.push(server)

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  // SAFETY: A TCP server always returns AddressInfo.
  const { port } = server.address() as AddressInfo

  return { origin: `http://127.0.0.1:${port}`, server }
}

describe('runRemoteUpdate', () => {
  it('ignores truncated progress lines when the stream drops during restart', async () => {
    let pid = 1001
    let healthChecks = 0

    const { origin } = await startServer((request, response) => {
      if (request.url === '/api/health') {
        healthChecks += 1

        if (healthChecks >= 3) {
          pid = 2002
        }

        response.setHeader('content-type', 'application/json')
        response.end(
          JSON.stringify({
            version: '0.1.0',
            hostname: 'remote-box',
            pid,
            installationMethod: 'pm2'
          })
        )

        return
      }

      if (request.method === 'POST' && request.url === '/api/update') {
        response.setHeader('content-type', 'text/plain; charset=utf-8')
        response.write(
          `${[
            `::treeport ${JSON.stringify({ type: 'plan', steps: ['Fetching changes', 'Restarting'] })}`,
            `::treeport ${JSON.stringify({ type: 'updated', commits: 1, head: 'abc1234 feat: update' })}`,
            `::treeport ${JSON.stringify({ type: 'step', label: 'Restarting' })}`,
            '::treeport {"type":"done","lab'
          ].join('\n')}`
        )
        response.end()

        return
      }

      response.statusCode = 404
      response.end()
    })

    const states: LocalServerUpdate[] = []

    const result = await runRemoteUpdate(
      origin,
      await createTempLogPath(),
      (update) => states.push(update),
      { restartTimeoutMs: 2_000, pollIntervalMs: 20 }
    )

    expect(result.outcome).toBe('updated')
    expect(result.head).toBe('abc1234 feat: update')
    expect(states.at(-1)?.status).toBe('updated')
  })

  it('keeps waiting when Restarting was initiated and exit arrived before shutdown completed', async () => {
    let pid = 1001
    let healthChecks = 0

    const { origin } = await startServer((request, response) => {
      if (request.url === '/api/health') {
        healthChecks += 1

        if (healthChecks >= 3) {
          pid = 2002
        }

        response.setHeader('content-type', 'application/json')
        response.end(
          JSON.stringify({
            version: '0.1.0',
            hostname: 'remote-box',
            pid,
            installationMethod: 'desktop-app'
          })
        )

        return
      }

      if (request.method === 'POST' && request.url === '/api/update') {
        response.setHeader('content-type', 'text/plain; charset=utf-8')
        response.end(
          `${[
            `::treeport ${JSON.stringify({ type: 'plan', steps: ['Fetching changes', 'Restarting'] })}`,
            `::treeport ${JSON.stringify({ type: 'updated', commits: 1, head: 'abc1234 feat: update' })}`,
            `::treeport ${JSON.stringify({ type: 'step', label: 'Restarting' })}`,
            `::treeport ${JSON.stringify({ type: 'exit', code: 0 })}`
          ].join('\n')}\n`
        )

        return
      }

      response.statusCode = 404
      response.end()
    })

    const states: LocalServerUpdate[] = []

    const result = await runRemoteUpdate(
      origin,
      await createTempLogPath(),
      (update) => states.push(update),
      { restartTimeoutMs: 2_000, pollIntervalMs: 20 }
    )

    expect(result.outcome).toBe('updated')
    expect(states.at(-1)?.status).toBe('updated')
  })

  it('fails immediately when the update exited without initiating a restart', async () => {
    let healthChecks = 0

    const { origin } = await startServer((request, response) => {
      if (request.url === '/api/health') {
        healthChecks += 1
        response.setHeader('content-type', 'application/json')
        response.end(
          JSON.stringify({
            version: '0.1.0',
            hostname: 'remote-box',
            pid: 1001,
            installationMethod: 'development'
          })
        )

        return
      }

      if (request.method === 'POST' && request.url === '/api/update') {
        response.setHeader('content-type', 'text/plain; charset=utf-8')
        response.end(
          `${[
            `::treeport ${JSON.stringify({ type: 'plan', steps: ['Fetching changes', 'Restarting'] })}`,
            `::treeport ${JSON.stringify({ type: 'updated', commits: 1, head: 'abc1234 feat: update' })}`,
            'Restart Treeport to apply: pnpm pm2 restart ecosystem.config.cjs under pm2, or restart pnpm start.',
            `::treeport ${JSON.stringify({ type: 'exit', code: 0 })}`
          ].join('\n')}\n`
        )

        return
      }

      response.statusCode = 404
      response.end()
    })

    const states: LocalServerUpdate[] = []

    const result = await runRemoteUpdate(
      origin,
      await createTempLogPath(),
      (update) => states.push(update),
      { restartTimeoutMs: 5_000, pollIntervalMs: 20 }
    )

    expect(result.outcome).toBe('failed')
    expect(healthChecks).toBe(2)
    expect(states.at(-1)?.error).toBe(
      'Treeport updated but didn’t restart. Restart it on that computer.'
    )
  })

  it('fails immediately when the Restarting step already failed', async () => {
    let healthChecks = 0

    const { origin } = await startServer((request, response) => {
      if (request.url === '/api/health') {
        healthChecks += 1
        response.setHeader('content-type', 'application/json')
        response.end(
          JSON.stringify({
            version: '0.1.0',
            hostname: 'remote-box',
            pid: 1001,
            installationMethod: 'pm2'
          })
        )

        return
      }

      if (request.method === 'POST' && request.url === '/api/update') {
        response.setHeader('content-type', 'text/plain; charset=utf-8')
        response.end(
          `${[
            `::treeport ${JSON.stringify({ type: 'plan', steps: ['Fetching changes', 'Restarting'] })}`,
            `::treeport ${JSON.stringify({ type: 'updated', commits: 1, head: 'abc1234 feat: update' })}`,
            `::treeport ${JSON.stringify({ type: 'step', label: 'Restarting' })}`,
            `::treeport ${JSON.stringify({ type: 'failed', label: 'Restarting', seconds: 3 })}`,
            `::treeport ${JSON.stringify({ type: 'exit', code: 1 })}`
          ].join('\n')}\n`
        )

        return
      }

      response.statusCode = 404
      response.end()
    })

    const states: LocalServerUpdate[] = []

    const result = await runRemoteUpdate(
      origin,
      await createTempLogPath(),
      (update) => states.push(update),
      { restartTimeoutMs: 5_000, pollIntervalMs: 20 }
    )

    expect(result.outcome).toBe('failed')
    expect(healthChecks).toBe(1)
    expect(
      states.at(-1)?.steps.find((step) => step.label === 'Restarting')?.seconds
    ).toBe(3)
  })
})
