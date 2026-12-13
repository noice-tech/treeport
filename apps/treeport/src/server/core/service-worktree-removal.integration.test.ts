import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import * as Effect from 'effect/Effect'
import { describe, expect, it, vi } from 'vitest'
import { GitError, GitPort } from './git.ts'
import {
  createCompletedWorktree,
  fixture
} from './service.integration-fixture.ts'
import { terminateDetachedWorktreeProcessesAsync } from './services/worktree/worktree-process-cleanup.ts'

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)

    return true
  } catch {
    return false
  }
}

describe('worktree removal detached process cleanup and partial-delete recovery', () => {
  it('terminates detached processes tagged with TREEPORT_WORKTREE_ID without affecting other worktrees', async () => {
    const targetWorktreeId = `wt_detached_${Date.now()}_target`
    const otherWorktreeId = `wt_detached_${Date.now()}_other`

    const stubbornTarget = spawn(
      process.execPath,
      ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'],
      {
        detached: true,
        stdio: 'ignore',
        env: {
          ...process.env,
          TREEPORT_WORKTREE_ID: targetWorktreeId
        }
      }
    )

    const unrelated = spawn(
      process.execPath,
      ['-e', 'setInterval(() => {}, 1000)'],
      {
        detached: true,
        stdio: 'ignore',
        env: {
          ...process.env,
          TREEPORT_WORKTREE_ID: otherWorktreeId
        }
      }
    )

    stubbornTarget.unref()
    unrelated.unref()

    const targetPid = stubbornTarget.pid!
    const otherPid = unrelated.pid!

    try {
      await vi.waitFor(() => {
        expect(isAlive(targetPid)).toBe(true)
        expect(isAlive(otherPid)).toBe(true)
      })

      const terminated = await terminateDetachedWorktreeProcessesAsync(
        targetWorktreeId,
        {
          graceMs: 150,
          killWaitMs: 500,
          pollIntervalMs: 20
        }
      )

      expect(terminated).toContain(targetPid)
      expect(terminated).not.toContain(otherPid)

      await vi.waitFor(() => {
        expect(isAlive(targetPid)).toBe(false)
      })
      expect(isAlive(otherPid)).toBe(true)
    } finally {
      try {
        process.kill(targetPid, 'SIGKILL')
      } catch {}

      try {
        process.kill(otherPid, 'SIGKILL')
      } catch {}
    }
  })

  it('stops a detached background writer tagged with TREEPORT_WORKTREE_ID before git worktree remove', async () => {
    const { main, service } = await fixture()
    const project = await service.registerProject(main)

    const worktree = await createCompletedWorktree(
      service,
      project.id,
      'detached-writer'
    )

    const writerDir = path.join(worktree.path, 'apps', 'website', '.astro')
    await fs.mkdir(writerDir, { recursive: true })

    const writer = spawn(
      process.execPath,
      [
        '-e',
        `
        const fs = require('node:fs');
        const path = require('node:path');
        const dir = ${JSON.stringify(writerDir)};
        setInterval(() => {
          try {
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, 'data-store.json'), String(Date.now()));
          } catch {}
        }, 15);
        `
      ],
      {
        cwd: worktree.path,
        detached: true,
        stdio: 'ignore',
        env: {
          ...process.env,
          TREEPORT_WORKTREE_ID: worktree.id
        }
      }
    )

    writer.unref()
    const writerPid = writer.pid!

    try {
      await vi.waitFor(async () => {
        await expect(
          fs.stat(path.join(writerDir, 'data-store.json'))
        ).resolves.toBeDefined()
      })

      const preview = await service.removePreview(worktree.id)

      const removal = await service.beginRemove(worktree.id, {
        confirmationToken: preview.confirmationToken,
        confirmDestructive: preview.warnings.length > 0
      })

      await vi.waitFor(
        async () => {
          expect((await service.getOperation(removal.id)).status).toBe(
            'completed'
          )
        },
        { timeout: 10_000 }
      )

      const completed = await service.getOperation(removal.id)
      expect(completed.result).toMatchObject({
        removed: true,
        cleanup: {
          status: 'completed',
          residualPath: null
        }
      })

      await vi.waitFor(() => {
        expect(isAlive(writerPid)).toBe(false)
      })
      await expect(fs.stat(worktree.path)).rejects.toThrow()
    } finally {
      try {
        process.kill(writerPid, 'SIGKILL')
      } catch {}
    }
  })

  it('recovers when git worktree remove partially deletes the checkout and fails with Directory not empty', async () => {
    const { main, service } = await fixture()
    const project = await service.registerProject(main)

    const worktree = await createCompletedWorktree(
      service,
      project.id,
      'partial-delete'
    )

    const residualDir = path.join(worktree.path, 'apps', 'website', '.astro')
    await fs.mkdir(residualDir, { recursive: true })
    await fs.writeFile(path.join(residualDir, 'data-store.json'), '{}')

    const preview = await service.removePreview(worktree.id)

    const { removal, spy } = await service.runEffect(
      Effect.gen(function* () {
        const realGit = yield* GitPort

        const removeSpy = vi
          .spyOn(realGit, 'removeWorktree')
          .mockImplementationOnce((_cwd, worktreePath) =>
            Effect.tryPromise({
              try: async () => {
                await fs.rm(path.join(worktreePath, '.git'), { force: true })
                throw new GitError(
                  'removeWorktree',
                  new Error(
                    `git worktree failed: error: failed to delete '${worktreePath}': Directory not empty`
                  )
                )
              },
              catch: (error) =>
                error instanceof GitError
                  ? error
                  : new GitError('removeWorktree', error)
            })
          )

        const started = yield* service.worktrees.beginRemove(worktree.id, {
          confirmationToken: preview.confirmationToken,
          confirmDestructive: preview.warnings.length > 0
        })

        return { removal: started, spy: removeSpy }
      })
    )

    try {
      await vi.waitFor(
        async () => {
          expect((await service.getOperation(removal.id)).status).toBe(
            'completed'
          )
        },
        { timeout: 10_000 }
      )

      const completed = await service.getOperation(removal.id)
      expect(completed.result).toMatchObject({
        removed: true,
        cleanup: {
          status: 'completed',
          residualPath: null
        }
      })
      await expect(fs.stat(worktree.path)).rejects.toThrow()
    } finally {
      spy.mockRestore()
    }
  })
})
