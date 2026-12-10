import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useLocation } from '@tanstack/react-router'
import type { BrowserApp } from '#protocol/browser'
import type { ProjectRecord } from '#protocol/project'
import type { TerminalAfterExit, TerminalRecord } from '#protocol/terminal'
import type { TerminalSize } from '#protocol/terminal-session'
import type { WebApp } from '@treeport/app-sdk'
import type { WorktreeRecord } from '#protocol/worktree'
import { parseResponse, rpc } from '../../api'
import { useSidebar } from '../../components/ui/sidebar'
import {
  removeProjectTerminal,
  upsertProjectTerminal
} from '../../project-cache'
import { projectsQueryKey } from '../../project-metadata'
import { terminalSessions } from '../../terminal-session'
import { TerminalView } from '../../terminal-view'
import { TerminalSplitWorkspace } from './terminal-split-workspace'
import {
  splitTerminalInLayout,
  terminalWorkspaceLayouts,
  worktreeWorkspaceLeaves,
  type TerminalSplitDirection,
  type WorkspaceLayoutLeaf
} from './terminal-workspace-layout'
import { terminalTarget, worktreeTarget } from '../../workspace-navigation'
import { useWorkspaceNavigate } from '../../workspace-router-navigation'
import { notifyError } from '../notifications/error-notifications'
import {
  browserTrace,
  forgetTerminalCorrelation,
  newBrowserCorrelationId,
  registerTerminalCorrelation
} from '../../agent-tracing'
import { useProjectSwitcherOpen } from '../sidebar/workspace-shell'

export interface CreateTerminalInput {
  name: string
  correlationId?: string
  command?: string
  afterExit?: TerminalAfterExit
  cwd?: string
  env?: Record<string, string>
}

interface CreateTerminalMutationInput extends CreateTerminalInput {
  worktreeId: string
  splitPlacement?: {
    targetTerminalId: string
    direction: TerminalSplitDirection
  }
  initialSize?: TerminalSize
  sequence: number
  projectId: string
  originPath: string
  requestedAt: number
  correlationId: string
}

export function useTerminalWorkflows({
  projects,
  selectedTerminal
}: {
  projects: ProjectRecord[]
  selectedTerminal: TerminalRecord | null
}) {
  const queryClient = useQueryClient()
  const { closeMobileWithoutFocusRestore } = useSidebar()
  const location = useLocation()
  const navigateToWorkspace = useWorkspaceNavigate()
  const closingTerminalIdsRef = useRef(new Set<string>())
  const closeRequestTailRef = useRef(Promise.resolve())
  const nextCreateSequenceRef = useRef(0)
  const locationPathRef = useRef(location.pathname)

  useLayoutEffect(() => {
    locationPathRef.current = location.pathname
  })

  const selectedTerminalId = selectedTerminal?.id ?? null

  const createTerminal = useMutation({
    mutationFn: async ({
      worktreeId,
      name,
      command,
      afterExit,
      cwd,
      env,
      initialSize,
      correlationId,
      requestedAt
    }: CreateTerminalMutationInput) => {
      browserTrace('terminal.create.request.started', correlationId, {
        queueWaitMs: Number((performance.now() - requestedAt).toFixed(3)),
        worktreeId
      })

      const json: CreateTerminalInput & { initialSize?: TerminalSize } = {
        name
      }

      if (command) {
        json.command = command
      }

      if (afterExit) {
        json.afterExit = afterExit
      }

      if (cwd) {
        json.cwd = cwd
      }

      if (env) {
        json.env = env
      }

      if (initialSize) {
        json.initialSize = initialSize
      }

      const result = await parseResponse(
        rpc.api.worktrees[':worktreeId'].terminals.$post(
          {
            param: { worktreeId },
            json
          },
          { init: { headers: { 'x-request-id': correlationId } } }
        )
      )

      return result.terminal
    },
    onSuccess: async (terminal, request) => {
      registerTerminalCorrelation(terminal.id, request.correlationId)
      browserTrace('terminal.create.response.received', request.correlationId, {
        elapsedMs: Number((performance.now() - request.requestedAt).toFixed(3)),
        terminalId: terminal.id,
        worktreeId: request.worktreeId
      })
      let targetFound = false
      let updatedWorktree: WorktreeRecord | null = null
      queryClient.setQueryData<ProjectRecord[]>(projectsQueryKey, (current) => {
        const update = upsertProjectTerminal(
          current,
          request.worktreeId,
          terminal
        )

        targetFound = update.found
        updatedWorktree =
          update.projects
            ?.flatMap((project) => project.worktrees)
            .find((worktree) => worktree.id === request.worktreeId) ?? null

        return update.projects
      })
      browserTrace('terminal.create.cache.updated', request.correlationId, {
        targetFound,
        terminalId: terminal.id
      })

      if (request.splitPlacement) {
        const { targetTerminalId, direction } = request.splitPlacement

        const leaves: WorkspaceLayoutLeaf[] = updatedWorktree
          ? worktreeWorkspaceLeaves(updatedWorktree)
          : [{ type: 'terminal', terminalId: terminal.id }]

        terminalWorkspaceLayouts.update(request.worktreeId, leaves, (layout) =>
          splitTerminalInLayout(
            layout,
            targetTerminalId,
            { type: 'terminal', terminalId: terminal.id },
            direction
          )
        )
      }

      if (!targetFound) {
        await queryClient.invalidateQueries({ queryKey: projectsQueryKey })
        browserTrace('terminal.create.cache.refetched', request.correlationId, {
          terminalId: terminal.id
        })

        return
      }

      const project = projects.find(
        (candidate) => candidate.id === request.projectId
      )

      const worktree = project?.worktrees.find(
        (candidate) => candidate.id === request.worktreeId
      )

      const shouldNavigate =
        request.sequence === nextCreateSequenceRef.current &&
        locationPathRef.current === request.originPath

      if (project && worktree && shouldNavigate) {
        browserTrace(
          'terminal.create.navigation.started',
          request.correlationId,
          {
            terminalId: terminal.id
          }
        )
        await navigateToWorkspace(
          terminalTarget(project.id, worktree.id, terminal.id),
          request.originPath ===
            worktreeTarget(project.id, worktree.id).pathname
        )
        browserTrace(
          'terminal.create.navigation.finished',
          request.correlationId,
          {
            terminalId: terminal.id
          }
        )
      }
    },
    onError: (error, request) => {
      browserTrace('terminal.create.failed', request.correlationId, {
        elapsedMs: Number((performance.now() - request.requestedAt).toFixed(3)),
        worktreeId: request.worktreeId
      })
      notifyError(error, {
        operation: `create terminal “${request.name}”`
      })
    }
  })

  const { mutate: mutateCreateTerminal } = createTerminal

  const closeTerminal = useMutation({
    mutationFn: ({
      terminal,
      correlationId,
      queuedAt
    }: {
      terminal: TerminalRecord
      index: number
      correlationId: string
      queuedAt: number
    }) => {
      const request = closeRequestTailRef.current.then(() => {
        browserTrace('terminal.remove.request.started', correlationId, {
          browserQueueWaitMs: Number((performance.now() - queuedAt).toFixed(3)),
          terminalId: terminal.id
        })

        return parseResponse(
          rpc.api.terminals[':terminalId'].$delete(
            { param: { terminalId: terminal.id } },
            { init: { headers: { 'x-request-id': correlationId } } }
          )
        )
      })

      closeRequestTailRef.current = request.then(
        () => undefined,
        () => undefined
      )

      return request
    },
    onError: (error, closed) => {
      browserTrace('terminal.remove.failed', closed.correlationId, {
        terminalId: closed.terminal.id
      })
      queryClient.setQueryData<ProjectRecord[]>(projectsQueryKey, (current) =>
        current?.map((project) => ({
          ...project,
          worktrees: project.worktrees.map((worktree) => {
            if (
              worktree.id !== closed.terminal.worktreeId ||
              worktree.terminals.some(
                (terminal) => terminal.id === closed.terminal.id
              )
            ) {
              return worktree
            }

            const terminals = [...worktree.terminals]
            terminals.splice(closed.index, 0, closed.terminal)

            return { ...worktree, terminals }
          })
        }))
      )
      notifyError(error, {
        operation: `close terminal “${closed.terminal.name}”`
      })
    },
    onSettled: (_, error, closed) => {
      browserTrace('terminal.remove.settled', closed.correlationId, {
        elapsedMs: Number((performance.now() - closed.queuedAt).toFixed(3)),
        failed: error !== null,
        terminalId: closed.terminal.id
      })
      closingTerminalIdsRef.current.delete(closed.terminal.id)

      if (!error) {
        forgetTerminalCorrelation(closed.terminal.id)
      }
    }
  })

  const { mutate: mutateCloseTerminal } = closeTerminal

  const createTerminalInWorktree = (
    project: ProjectRecord,
    worktree: WorktreeRecord,
    input: CreateTerminalInput,
    splitPlacement?: {
      targetTerminalId: string
      direction: TerminalSplitDirection
    }
  ) => {
    const currentProject = projects.find(
      (candidate) => candidate.id === project.id
    )

    const currentWorktree = currentProject?.worktrees.find(
      (candidate) => candidate.id === worktree.id
    )

    if (
      !currentProject ||
      !currentWorktree ||
      currentProject.availability.state === 'unavailable' ||
      currentWorktree.prunable
    ) {
      return
    }

    const initialSize =
      selectedTerminal?.worktreeId === currentWorktree.id
        ? terminalSessions.getInitialSize(selectedTerminal.id)
        : null

    const sequence = ++nextCreateSequenceRef.current
    const correlationId = input.correlationId ?? newBrowserCorrelationId()
    const requestedAt = performance.now()
    browserTrace('terminal.create.command.admitted', correlationId, {
      sequence,
      worktreeId: currentWorktree.id
    })
    closeMobileWithoutFocusRestore()

    const mutation: CreateTerminalMutationInput = {
      worktreeId: currentWorktree.id,
      name: input.name,
      sequence,
      projectId: currentProject.id,
      originPath: location.pathname,
      requestedAt,
      correlationId
    }

    if (splitPlacement) {
      mutation.splitPlacement = splitPlacement
    }

    if (input.command) {
      mutation.command = input.command
    }

    if (input.afterExit) {
      mutation.afterExit = input.afterExit
    }

    if (input.cwd) {
      mutation.cwd = input.cwd
    }

    if (input.env) {
      mutation.env = { ...input.env }
    }

    if (initialSize) {
      mutation.initialSize = initialSize
    }

    mutateCreateTerminal(mutation)
  }

  const requestCloseTerminal = (
    terminal: TerminalRecord,
    runtimeMetadata?: { title: string | null; hasForegroundProcess: boolean }
  ) => {
    const project = projects.find((candidate) =>
      candidate.worktrees.some(
        (worktree) => worktree.id === terminal.worktreeId
      )
    )

    const worktree = project?.worktrees.find(
      (candidate) => candidate.id === terminal.worktreeId
    )

    if (
      !project ||
      !worktree ||
      closingTerminalIdsRef.current.has(terminal.id)
    ) {
      return
    }

    const title =
      runtimeMetadata?.title ??
      terminalSessions.getTitleSnapshot().get(terminal.id) ??
      terminal.name

    const hasForegroundProcess =
      runtimeMetadata?.hasForegroundProcess ??
      terminalSessions.getForegroundProcessSnapshot().has(terminal.id)

    if (
      hasForegroundProcess &&
      !window.confirm(
        `Close terminal “${title}”? Its foreground process will be terminated.`
      )
    ) {
      return
    }

    const index = worktree.terminals.findIndex(
      (candidate) => candidate.id === terminal.id
    )

    const correlationId = newBrowserCorrelationId()
    const queuedAt = performance.now()
    browserTrace('terminal.remove.command.admitted', correlationId, {
      terminalId: terminal.id,
      worktreeId: terminal.worktreeId
    })
    closingTerminalIdsRef.current.add(terminal.id)
    void queryClient.cancelQueries({ queryKey: projectsQueryKey })

    if (selectedTerminalId === terminal.id) {
      const nextTerminal =
        worktree.terminals
          .slice(index + 1)
          .find(
            (candidate) => !closingTerminalIdsRef.current.has(candidate.id)
          ) ??
        worktree.terminals
          .slice(0, index)
          .reverse()
          .find((candidate) => !closingTerminalIdsRef.current.has(candidate.id))

      browserTrace('terminal.remove.navigation.started', correlationId, {
        nextTerminalId: nextTerminal?.id ?? null,
        terminalId: terminal.id
      })
      void navigateToWorkspace(
        nextTerminal
          ? terminalTarget(project.id, worktree.id, nextTerminal.id)
          : worktreeTarget(project.id, worktree.id),
        true
      ).then(() => {
        browserTrace('terminal.remove.navigation.finished', correlationId, {
          nextTerminalId: nextTerminal?.id ?? null,
          terminalId: terminal.id
        })
      })
    }

    terminalSessions.forget(terminal.id)
    browserTrace('terminal.remove.session.forgotten', correlationId, {
      terminalId: terminal.id
    })
    queryClient.setQueryData<ProjectRecord[]>(
      projectsQueryKey,
      (current) =>
        removeProjectTerminal(current, worktree.id, terminal.id).projects
    )
    browserTrace('terminal.remove.cache.updated', correlationId, {
      terminalId: terminal.id
    })
    mutateCloseTerminal({ terminal, index, correlationId, queuedAt })
  }

  return {
    createTerminalInWorktree,
    requestCloseTerminal
  }
}

export function TerminalWorkspace({
  selectedWorktree,
  selectedTerminal,
  selectedApp,
  retainedApps,
  renderApp,
  loading,
  dialogOpen,
  onSelectTerminal,
  onSelectApp
}: {
  selectedWorktree: WorktreeRecord | null
  selectedTerminal: TerminalRecord | null
  selectedApp: BrowserApp | WebApp | null
  retainedApps: Array<BrowserApp | WebApp>
  renderApp: (
    app: BrowserApp | WebApp,
    options: { active: boolean; focused: boolean }
  ) => ReactNode
  loading: boolean
  dialogOpen: boolean
  onSelectTerminal: (terminal: TerminalRecord) => void
  onSelectApp: (app: BrowserApp | WebApp) => void
}) {
  const queryClient = useQueryClient()
  const { isMobile, openMobile: drawerOpen } = useSidebar()
  const projectSwitcherOpen = useProjectSwitcherOpen()

  const autoFocusBlocked =
    dialogOpen || projectSwitcherOpen || (isMobile && drawerOpen)

  const onStatusChange = () =>
    void queryClient.invalidateQueries({ queryKey: projectsQueryKey })

  const activeItem = selectedApp
    ? { id: selectedApp.id, kind: 'app' as const }
    : selectedTerminal
      ? { id: selectedTerminal.id, kind: 'terminal' as const }
      : null

  if (selectedWorktree && activeItem) {
    return (
      <TerminalSplitWorkspace
        worktree={selectedWorktree}
        selectedItemId={activeItem.id}
        selectedItemKind={activeItem.kind}
        loading={loading}
        autoFocusBlocked={autoFocusBlocked}
        retainedApps={retainedApps}
        renderApp={renderApp}
        onSelectTerminal={onSelectTerminal}
        onSelectApp={onSelectApp}
        onStatusChange={onStatusChange}
      />
    )
  }

  return (
    <>
      <TerminalView
        worktree={selectedWorktree}
        terminal={selectedTerminal}
        loading={loading}
        active
        autoFocusBlocked={autoFocusBlocked}
        onActivate={() => undefined}
        onStatusChange={onStatusChange}
      />
      {retainedApps.map((app) => (
        <div key={app.id} className="hidden">
          {renderApp(app, { active: false, focused: false })}
        </div>
      ))}
    </>
  )
}
