import {
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode
} from 'react'
import {
  ArrowUturnLeftIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  DocumentDuplicateIcon,
  EnvelopeIcon,
  FolderPlusIcon,
  GlobeAltIcon,
  LinkSlashIcon,
  PencilIcon,
  PlusIcon,
  TrashIcon,
  XMarkIcon
} from '@heroicons/react/16/solid'
import { Columns2Icon, LoaderCircleIcon, Rows2Icon } from 'lucide-react'
import type { BrowserApp } from '#protocol/browser'
import type { ProjectRecord } from '#protocol/project'
import type { TerminalRecord } from '#protocol/terminal'
import type {
  TreeDecoration,
  TreeDecorationTone,
  WebApp
} from '@treeport/app-sdk'
import type { WorktreeRecord } from '#protocol/worktree'
import { Button } from '../../components/ui/button'
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger
} from '../../components/ui/hover-card'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger
} from '../../components/ui/context-menu'
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem
} from '../../components/ui/sidebar'
import {
  TerminalStatusIcon,
  terminalAttentionColor
} from '../../components/terminal-status-icon'
import { cn } from '../../lib/utils'
import {
  terminalActivityLabel,
  terminalDisplayTitle,
  terminalTitleInTree,
  terminalSessions
} from '../../terminal-session'
import { notifyError } from '../notifications/error-notifications'
import { ReorderableItems } from '../../use-reorderable-items'
import { useTerminalNavigationMetadata } from '../../terminal-runtime-metadata-react'
import {
  terminalLayoutDrag,
  type WorkspaceDragItem
} from '../terminals/terminal-layout-drag'
import {
  disconnectTerminalFromLayout,
  normalizeTerminalWorkspaceLayout,
  reorderWorkspaceLayout,
  splitTerminalInLayout,
  terminalIdsInLayoutNode,
  terminalWorkspaceLayouts,
  worktreeWorkspaceLeaves,
  type TerminalSplitDirection,
  type WorkspaceLayoutLeaf
} from '../terminals/terminal-workspace-layout'
import { WebAppIcon } from '../web-apps/web-app-icon'
import type {
  PendingWorktreeCreation,
  RemovalStage
} from '../worktrees/worktree-workflows'
import { WorktreeTitleDialog } from '../worktrees/worktree-title-dialog'
import { SidebarAction } from './sidebar-action'
import { isApplePlatform } from '../../lib/platform'
import { useProjectSwitcher } from './workspace-shell'

function copyText(text: string) {
  const copyBuffer = document.createElement('textarea')
  copyBuffer.value = text
  copyBuffer.readOnly = true
  copyBuffer.style.position = 'fixed'
  copyBuffer.style.left = '-9999px'
  copyBuffer.style.opacity = '0'
  ;(document.activeElement?.parentElement ?? document.body).appendChild(
    copyBuffer
  )
  copyBuffer.focus({ preventScroll: true })
  copyBuffer.select()
  copyBuffer.setSelectionRange(0, text.length)
  const copied = document.execCommand('copy')
  copyBuffer.remove()

  if (!copied) {
    void navigator.clipboard?.writeText(text).catch(() => undefined)
  }
}

const treeDecorationToneClasses = {
  neutral: 'text-zinc-400',
  info: 'text-blue-400',
  success: 'text-emerald-400',
  warning: 'text-amber-400',
  danger: 'text-rose-400',
  done: 'text-violet-400'
} satisfies Record<TreeDecorationTone, string>

const treeDecorationToneRank = (tone: TreeDecorationTone) =>
  tone === 'danger' ? 0 : tone === 'warning' ? 1 : 2

const VISIBLE_TREE_DECORATIONS = 2

const COLLAPSED_TERMINALS_STORAGE_KEY = 'treeport-collapsed-terminals'

function sortTreeDecorations(decorations: TreeDecoration[]): TreeDecoration[] {
  return [...decorations].sort(
    (left, right) =>
      treeDecorationToneRank(left.tone) - treeDecorationToneRank(right.tone)
  )
}

function TreeDecorationLabel({
  decoration,
  className
}: {
  decoration: TreeDecoration
  className?: string
}) {
  return (
    <span
      className={cn(
        'flex min-w-0 items-center gap-1 text-xs font-normal',
        decoration.icon
          ? 'text-zinc-500'
          : treeDecorationToneClasses[decoration.tone],
        className
      )}
    >
      {decoration.icon ? (
        <span
          aria-hidden
          className={cn(
            'size-3 shrink-0 bg-current mask-contain mask-center mask-no-repeat',
            treeDecorationToneClasses[decoration.tone]
          )}
          style={{
            maskImage: `url("data:image/svg+xml,${encodeURIComponent(decoration.icon)}")`
          }}
        />
      ) : null}
      <span className="min-w-0 truncate">{decoration.text}</span>
    </span>
  )
}

function TreeIcon({ className }: { className: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path className="tree-icon-trunk" pathLength={1} d="M12 21V3" />
      <path
        className="tree-icon-tier-low"
        pathLength={1}
        d="M12 16l-6.5 4M12 16l6.5 4"
      />
      <path
        className="tree-icon-tier-mid"
        pathLength={1}
        d="M12 11.5l-5 3.5M12 11.5l5 3.5"
      />
      <path
        className="tree-icon-tier-top"
        pathLength={1}
        d="M12 7 8.5 9.5M12 7l3.5 2.5"
      />
    </svg>
  )
}

function WorktreeShell({
  name,
  title,
  icon,
  status,
  decorations = [],
  selected = false,
  pending = false,
  titlePending = false,
  id,
  className,
  ariaLabel,
  onClick,
  onOpenDecoration
}: {
  name: string
  title: string
  icon: ReactNode
  status?: ReactNode
  decorations?: TreeDecoration[]
  selected?: boolean
  pending?: boolean
  titlePending?: boolean
  id?: string
  className?: string
  ariaLabel?: string | undefined
  onClick?: () => void
  onOpenDecoration?: (url: string) => void
}) {
  const [decorationsOpen, setDecorationsOpen] = useState(false)

  const classes = cn(
    'worktree-row flex h-auto min-h-8 max-[700px]:h-auto w-full min-w-0 items-center justify-start gap-1.5 rounded-md px-2 py-1 text-left text-[0.8125rem]/4 font-medium min-[701px]:text-sm/5 min-[701px]:min-h-8 min-[701px]:py-0.5',
    pending
      ? 'text-zinc-400'
      : selected
        ? 'selected text-zinc-50 bg-transparent!'
        : 'text-zinc-200',
    onClick && 'hover:bg-white/5 hover:text-zinc-50 active:bg-white/8',
    'max-[700px]:flex-1 max-[700px]:hover:bg-transparent max-[700px]:active:bg-transparent',
    pending && 'pointer-events-none',
    className
  )

  const sortedDecorations = sortTreeDecorations(decorations)
  const hiddenDecorations = sortedDecorations.slice(VISIBLE_TREE_DECORATIONS)

  const content = (
    <>
      {icon}
      <span className="flex min-w-12 flex-1 flex-col">
        <span
          className={cn('truncate', titlePending && 'worktree-title-pending')}
          title={name}
        >
          {name}
        </span>
        {status}
      </span>
      {decorations.length ? (
        <HoverCard open={decorationsOpen} onOpenChange={setDecorationsOpen}>
          <HoverCardTrigger asChild>
            {/* EXTERNAL: An empty title stops the row's native title from stacking on this hover card. */}
            <span title="" className="flex min-w-0 items-center gap-2.5">
              {sortedDecorations
                .slice(0, VISIBLE_TREE_DECORATIONS)
                .map((decoration) => (
                  <TreeDecorationLabel
                    key={decoration.key}
                    decoration={decoration}
                    className="max-w-28"
                  />
                ))}
              {hiddenDecorations.length ? (
                <span className="shrink-0 text-xs font-medium text-zinc-500 tabular-nums">
                  +{hiddenDecorations.length}
                </span>
              ) : null}
            </span>
          </HoverCardTrigger>
          <HoverCardContent
            side="right"
            align="start"
            className="flex w-max max-w-80 flex-col"
            onClick={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
            onContextMenu={(event) => event.stopPropagation()}
          >
            {sortedDecorations.map((decoration) => {
              const row = (
                <>
                  <TreeDecorationLabel
                    decoration={decoration}
                    className="text-sm"
                  />
                  <span className="line-clamp-2 text-[0.8125rem]/4.5 text-zinc-400 wrap-anywhere">
                    {decoration.title}
                  </span>
                </>
              )

              return decoration.url ? (
                <button
                  key={decoration.key}
                  type="button"
                  className="flex flex-col gap-0.5 rounded-sm px-2 py-1.5 text-left outline-none hover:bg-white/7 focus-visible:bg-white/7 active:bg-white/10"
                  onClick={() => {
                    setDecorationsOpen(false)
                    onOpenDecoration?.(decoration.url!)
                  }}
                >
                  {row}
                </button>
              ) : (
                <div
                  key={decoration.key}
                  className="flex flex-col gap-0.5 px-2 py-1.5"
                >
                  {row}
                </div>
              )
            })}
          </HoverCardContent>
        </HoverCard>
      ) : null}
    </>
  )

  if (!onClick && !pending) {
    return (
      <div
        id={id}
        className={cn(classes, 'cursor-default')}
        title={title}
        aria-label={ariaLabel}
      >
        {content}
      </div>
    )
  }

  return (
    <SidebarMenuButton asChild isActive={selected}>
      <Button
        id={id}
        variant="ghost"
        type="button"
        className={classes}
        onClick={pending ? undefined : onClick}
        onMouseDown={(event) => {
          // EXTERNAL: A pointer click on iPadOS blurs the terminal and drops the keyboard mid-switch.
          event.preventDefault()
        }}
        title={title}
        role={pending ? 'status' : undefined}
        aria-label={pending ? `Creating tree ${name}` : ariaLabel}
        aria-live={pending || ariaLabel ? 'polite' : undefined}
        aria-disabled={pending || undefined}
        tabIndex={pending ? -1 : undefined}
      >
        {content}
      </Button>
    </SidebarMenuButton>
  )
}

function BrowserAppFavicon({ url }: { url: string | null }) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null)

  return url && failedUrl !== url ? (
    <img
      src={url}
      alt=""
      className="size-4 shrink-0 object-contain [color-scheme:dark] min-[701px]:size-3.5"
      referrerPolicy="no-referrer"
      onError={() => setFailedUrl(url)}
    />
  ) : (
    <GlobeAltIcon
      className="size-4 shrink-0 min-[701px]:size-3.5"
      aria-hidden="true"
    />
  )
}

function BrowserAppLoadingIcon() {
  const [showSpinner, setShowSpinner] = useState(false)

  useEffect(() => {
    const timer = window.setTimeout(() => setShowSpinner(true), 200)

    return () => window.clearTimeout(timer)
  }, [])

  return showSpinner ? (
    <LoaderCircleIcon
      className="size-4 shrink-0 text-zinc-500 motion-safe:animate-spin min-[701px]:size-3.5"
      aria-hidden="true"
    />
  ) : (
    <GlobeAltIcon
      className="size-4 shrink-0 fill-zinc-500 min-[701px]:size-3.5"
      aria-hidden="true"
    />
  )
}

type SidebarWorkspaceItem =
  | {
      id: string
      kind: 'terminal'
      worktreeId: string
      terminal: TerminalRecord
    }
  | {
      id: string
      kind: 'app'
      worktreeId: string
      app: BrowserApp | WebApp
    }

export interface WorkspaceTreeProps {
  projects: ProjectRecord[]
  projectsPending: boolean
  projectsError: boolean
  projectsLoaded: boolean
  activeProject: ProjectRecord | null
  selectedWorktree: WorktreeRecord | null
  selectedItemId: string | null
  webAppRuntimeTitles: Record<string, string>
  browserAppLoading: Record<string, boolean>
  browserAppFavicons: Record<string, string | null>
  shortcutsBlocked: boolean
  pendingWorktrees: PendingWorktreeCreation[]
  pendingRemovals: Record<string, RemovalStage>
  onRetryProjects: () => void
  onSelectTerminal: (terminal: TerminalRecord) => void
  onSelectApp: (app: BrowserApp | WebApp) => void
  onCloseTerminal: (terminal: TerminalRecord) => void
  onCloseApp: (app: BrowserApp | WebApp, trigger?: HTMLElement) => void
  onMakeProjectFromTerminal: (terminal: TerminalRecord) => void
  onReorderTerminals: (worktree: WorktreeRecord, terminalIds: string[]) => void
  onReorderTools: (worktree: WorktreeRecord, appIds: string[]) => void
  onSelectWorktree: (worktree: WorktreeRecord) => void
  onPrepareRemoval: (
    worktree: WorktreeRecord,
    trigger: HTMLElement
  ) => Promise<void>
  onOpenAppDialog: (
    project: ProjectRecord,
    worktree: WorktreeRecord | null,
    trigger: HTMLElement
  ) => void
  onOpenWorktreeDialog: (project: ProjectRecord, trigger: HTMLElement) => void
  onOpenBrowserUrl: (
    project: ProjectRecord,
    worktree: WorktreeRecord,
    url: string
  ) => void
}

export function WorkspaceTree({
  projects,
  projectsPending,
  projectsError,
  projectsLoaded,
  activeProject,
  selectedWorktree,
  selectedItemId,
  webAppRuntimeTitles,
  browserAppLoading,
  browserAppFavicons,
  shortcutsBlocked,
  pendingWorktrees,
  pendingRemovals,
  onRetryProjects,
  onSelectTerminal: selectTerminal,
  onSelectApp: selectApp,
  onCloseTerminal: closeTerminal,
  onCloseApp: closeApp,
  onMakeProjectFromTerminal: makeProjectFromTerminal,
  onReorderTerminals: reorderTerminals,
  onReorderTools: reorderTools,
  onSelectWorktree: selectWorktree,
  onPrepareRemoval: prepareRemoval,
  onOpenAppDialog,
  onOpenWorktreeDialog,
  onOpenBrowserUrl
}: WorkspaceTreeProps) {
  useSyncExternalStore(
    terminalWorkspaceLayouts.subscribe,
    terminalWorkspaceLayouts.getSnapshot,
    terminalWorkspaceLayouts.getSnapshot
  )

  const [titleWorktree, setTitleWorktree] = useState<WorktreeRecord | null>(
    null
  )

  const [collapsedTerminalIds, setCollapsedTerminalIds] = useState(
    () =>
      new Set(
        localStorage
          .getItem(COLLAPSED_TERMINALS_STORAGE_KEY)
          ?.split(',')
          .filter(Boolean) ?? []
      )
  )

  const terminalOwners = new Map(
    projects.flatMap((project) =>
      project.worktrees.flatMap((worktree) =>
        worktree.terminals.map(
          (terminal) => [terminal.id, { terminal, worktree }] as const
        )
      )
    )
  )

  const toggleTerminalChildren = (terminalId: string) => {
    const next = new Set(collapsedTerminalIds)

    if (!next.delete(terminalId)) {
      next.add(terminalId)
    }

    const retained = [...next].filter((id) => terminalOwners.has(id))
    localStorage.setItem(COLLAPSED_TERMINALS_STORAGE_KEY, retained.join(','))
    setCollapsedTerminalIds(new Set(retained))
  }

  const {
    attention: terminalAttention,
    titles: runtimeTitles,
    programs: terminalPrograms,
    activity: terminalActivity
  } = useTerminalNavigationMetadata()

  const desktopBridge = window.treeportDesktop

  const newWorktreeShortcut = desktopBridge?.onCommand
    ? desktopBridge.platform === 'darwin'
      ? '⌘N'
      : 'Ctrl+N'
    : null

  const usesMacKeyboard = isApplePlatform()

  const orderedWorktrees = new Map(
    projects.map((project) => {
      const ids = new Set(project.worktrees.map((worktree) => worktree.id))

      const withChildTrees = (worktree: WorktreeRecord): WorktreeRecord[] => [
        worktree,
        ...project.worktrees
          .filter(
            (candidate) =>
              candidate.originWorktreeId === worktree.id &&
              candidate.id !== worktree.id
          )
          .flatMap(withChildTrees)
      ]

      return [
        project.id,
        project.worktrees
          .filter(
            (worktree) =>
              !worktree.originWorktreeId || !ids.has(worktree.originWorktreeId)
          )
          .flatMap(withChildTrees)
      ] as const
    })
  )

  const workspaceTrees = new Map<
    string,
    {
      visibleItems: SidebarWorkspaceItem[]
      allItems: SidebarWorkspaceItem[]
      depths: Map<string, number>
      childCounts: Map<string, number>
      runningDescendants: Map<string, number>
      splitMembers: Map<string, 'first' | 'middle' | 'last'>
      activeSplitMemberIds: Set<string>
    }
  >()

  for (const project of projects) {
    for (const worktree of project.worktrees) {
      const terminalsById = new Map(
        worktree.terminals.map((terminal) => [terminal.id, terminal])
      )

      const appsById = new Map(
        worktree.workspaceItems
          .filter(
            (candidate): candidate is BrowserApp | WebApp =>
              candidate.kind !== 'terminal'
          )
          .map((app) => [app.id, app])
      )

      const itemsById = new Map<string, SidebarWorkspaceItem>()

      for (const terminal of worktree.terminals) {
        itemsById.set(terminal.id, {
          id: terminal.id,
          kind: 'terminal',
          worktreeId: worktree.id,
          terminal
        })
      }

      for (const app of appsById.values()) {
        itemsById.set(app.id, {
          id: app.id,
          kind: 'app',
          worktreeId: worktree.id,
          app
        })
      }

      const layout = normalizeTerminalWorkspaceLayout(
        terminalWorkspaceLayouts.read(worktree.id),
        worktreeWorkspaceLeaves(worktree)
      )

      const groups = layout.groups.map(terminalIdsInLayoutNode)
      const splitMembers = new Map<string, 'first' | 'middle' | 'last'>()
      const activeSplitMemberIds = new Set<string>()
      const childGroups = new Map<string, string[][]>()
      const rootGroups: string[][] = []

      for (const groupIds of groups) {
        const singleItemId = groupIds.length === 1 ? groupIds[0]! : null
        const singleApp = singleItemId ? appsById.get(singleItemId) : undefined

        const parentId = singleItemId
          ? (terminalsById.get(singleItemId)?.parentTerminalId ??
            (singleApp?.kind === 'browser' ? singleApp.parentTerminalId : null))
          : null

        if (
          parentId &&
          parentId !== groupIds[0] &&
          terminalsById.has(parentId)
        ) {
          childGroups.set(parentId, [
            ...(childGroups.get(parentId) ?? []),
            groupIds
          ])
        } else {
          rootGroups.push(groupIds)
        }
      }

      const visibleIds: string[] = []
      const depths = new Map<string, number>()
      const childCounts = new Map<string, number>()
      const runningDescendants = new Map<string, number>()

      const visitGroup = (
        groupIds: string[],
        depth: number,
        visible: boolean
      ): number => {
        let running = 0
        const unvisitedIds = groupIds.filter((id) => !depths.has(id))

        for (const itemId of unvisitedIds) {
          depths.set(itemId, depth)

          if (visible) {
            visibleIds.push(itemId)
          }
        }

        for (const itemId of unvisitedIds) {
          const children = childGroups.get(itemId) ?? []
          let childRunning = 0

          for (const child of children) {
            childRunning += visitGroup(
              child,
              depth + 1,
              visible && !collapsedTerminalIds.has(itemId)
            )
          }

          childCounts.set(itemId, children.length)
          runningDescendants.set(itemId, childRunning)
          const terminal = terminalsById.get(itemId)
          running +=
            childRunning + (terminal && terminal.status === 'running' ? 1 : 0)
        }

        return running
      }

      for (const groupIds of rootGroups) {
        visitGroup(groupIds, 0, true)
      }

      for (const groupIds of groups) {
        visitGroup(groupIds, 0, true)
      }

      for (const groupIds of groups) {
        if (groupIds.length < 2) {
          continue
        }

        if (selectedItemId && groupIds.includes(selectedItemId)) {
          for (const id of groupIds) {
            activeSplitMemberIds.add(id)
          }
        }

        groupIds.forEach((itemId, index) => {
          splitMembers.set(
            itemId,
            index === 0
              ? 'first'
              : index === groupIds.length - 1
                ? 'last'
                : 'middle'
          )
        })
      }

      const allItems = groups
        .flat()
        .map((id) => itemsById.get(id))
        .filter((item): item is SidebarWorkspaceItem => item !== undefined)

      workspaceTrees.set(worktree.id, {
        visibleItems: visibleIds
          .map((id) => itemsById.get(id))
          .filter((item): item is SidebarWorkspaceItem => item !== undefined),
        allItems,
        depths,
        childCounts,
        runningDescendants,
        splitMembers,
        activeSplitMemberIds
      })
    }
  }

  const projectSwitcher = useProjectSwitcher()

  const selectedVisibleItems = selectedWorktree
    ? (workspaceTrees.get(selectedWorktree.id)?.visibleItems ?? [])
    : []

  const selectItem = (item: SidebarWorkspaceItem) => {
    if (item.kind === 'terminal') {
      selectTerminal(item.terminal)
    } else {
      selectApp(item.app)
    }
  }

  const splitItemIntoCurrent = (
    worktree: WorktreeRecord,
    item: SidebarWorkspaceItem,
    direction: TerminalSplitDirection
  ) => {
    if (!selectedItemId || selectedItemId === item.id) {
      return
    }

    const leaf: WorkspaceLayoutLeaf =
      item.kind === 'terminal'
        ? { type: 'terminal', terminalId: item.id }
        : { type: 'app', appId: item.id }

    terminalWorkspaceLayouts.update(
      worktree.id,
      worktreeWorkspaceLeaves(worktree),
      (layout) => splitTerminalInLayout(layout, selectedItemId, leaf, direction)
    )
    selectItem(item)
  }

  const disconnectItemFromSplit = (worktree: WorktreeRecord, itemId: string) =>
    terminalWorkspaceLayouts.update(
      worktree.id,
      worktreeWorkspaceLeaves(worktree),
      (layout) => disconnectTerminalFromLayout(layout, itemId)
    )

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      const modifierPressed = usesMacKeyboard
        ? event.metaKey && !event.ctrlKey
        : event.ctrlKey && !event.metaKey

      const offset =
        event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0

      if (
        !offset ||
        !modifierPressed ||
        !event.shiftKey ||
        event.altKey ||
        event.isComposing
      ) {
        return
      }

      const count = selectedVisibleItems.length

      if (shortcutsBlocked || projectSwitcher.openRef.current || count < 2) {
        return
      }

      event.preventDefault()
      event.stopPropagation()

      const selectedIndex = selectedVisibleItems.findIndex(
        (item) => item.id === selectedItemId
      )

      const nextIndex =
        selectedIndex === -1
          ? offset === 1
            ? 0
            : count - 1
          : (selectedIndex + offset + count) % count

      selectItem(selectedVisibleItems[nextIndex]!)
    }

    document.addEventListener('keydown', keydown, true)

    return () => document.removeEventListener('keydown', keydown, true)
  })

  return (
    <nav
      className="tree min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-1.5 pt-1.5 pb-3 min-[701px]:px-1.5 min-[701px]:pt-2 min-[701px]:pb-4 [scrollbar-color:var(--color-zinc-700)_transparent]"
      aria-label="Projects and trees"
    >
      {projectsPending ? (
        <p className="sidebar-note px-2 py-2 text-sm text-zinc-500 min-[701px]:text-sm">
          Loading projects…
        </p>
      ) : null}
      {projectsError && !projectsLoaded ? (
        <div className="flex flex-col items-start gap-2 px-2 py-3">
          <p className="sidebar-note text-sm text-rose-300 min-[701px]:text-sm">
            Projects could not be loaded.
          </p>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={onRetryProjects}
          >
            Retry
          </Button>
        </div>
      ) : null}
      {!projectsPending && !projectsError && !projects.length ? (
        <p className="sidebar-note px-2 py-2 text-sm text-pretty text-zinc-500 min-[701px]:text-sm">
          Open a folder or Git repository to begin.
        </p>
      ) : null}
      <div className="grid gap-4 max-[700px]:gap-2">
        {projects
          .filter((project) => project.id === activeProject?.id)
          .map((project) => (
            <div className="project-tree min-w-0" key={project.id}>
              {project.availability.state === 'unavailable' ? (
                <p
                  className="mx-1 mb-2 rounded-md bg-amber-400/8 px-2 py-1.5 text-sm text-amber-200"
                  role="status"
                >
                  {project.availability.message || 'Project folder unavailable'}
                </p>
              ) : null}
              <SidebarMenu className="gap-1.5 min-[701px]:gap-2">
                {orderedWorktrees.get(project.id)!.map((worktree) => (
                  <SidebarMenuItem
                    key={worktree.id}
                    className={cn(
                      'group/worktree min-w-0',
                      project.kind !== 'folder' && '-mx-1.5 px-1.5 py-1',
                      project.kind !== 'folder' &&
                        selectedWorktree?.id === worktree.id &&
                        'bg-white/5',
                      project.worktrees.some(
                        (candidate) =>
                          candidate.id === worktree.originWorktreeId
                      ) && 'worktree-origin-child'
                    )}
                  >
                    {project.kind === 'folder' ? null : (
                      <ContextMenu>
                        <ContextMenuTrigger asChild>
                          <div
                            className={cn(
                              'relative min-w-0 max-[700px]:flex max-[700px]:items-center max-[700px]:gap-0.5 max-[700px]:rounded-md max-[700px]:[@media(hover:hover)_and_(pointer:fine)]:has-[button:hover]:bg-white/5 max-[700px]:has-[button:active]:bg-white/10 max-[700px]:select-none',
                              selectedWorktree?.id === worktree.id &&
                                'max-[700px]:bg-white/8'
                            )}
                          >
                            <WorktreeShell
                              id={`worktree-${worktree.id}`}
                              name={
                                worktree.title ??
                                worktree.pendingTitle ??
                                worktree.name
                              }
                              titlePending={worktree.pendingTitle !== null}
                              title={
                                worktree.kind === 'folder'
                                  ? worktree.path
                                  : `${(worktree.title ?? worktree.pendingTitle) ? `${worktree.name} · ` : ''}${worktree.path}${
                                      worktree.branch
                                        ? ` · ${worktree.branch}`
                                        : ` · detached at ${worktree.head.slice(
                                            0,
                                            8
                                          )}`
                                    }`
                              }
                              decorations={worktree.decorations}
                              selected={selectedWorktree?.id === worktree.id}
                              className="min-[701px]:pr-7"
                              ariaLabel={
                                pendingRemovals[worktree.id] === 'checking'
                                  ? `${worktree.name}, preparing removal`
                                  : pendingRemovals[worktree.id]
                                    ? `${worktree.name}, removing`
                                    : undefined
                              }
                              onOpenDecoration={(url) =>
                                onOpenBrowserUrl(project, worktree, url)
                              }
                              icon={
                                <TreeIcon
                                  className={cn(
                                    'size-4 shrink-0 min-[701px]:size-3.5!',
                                    pendingRemovals[worktree.id]
                                      ? 'tree-icon-removing text-rose-400'
                                      : selectedWorktree?.id === worktree.id
                                        ? 'text-zinc-300'
                                        : 'text-zinc-500'
                                  )}
                                />
                              }
                            />
                            <div className="worktree-actions absolute inset-y-0 right-0 z-10 flex items-center opacity-0 group-hover/worktree:opacity-100 group-focus-within/worktree:opacity-100 max-[700px]:static max-[700px]:shrink-0 max-[700px]:opacity-100">
                              <SidebarAction
                                label={`New app in ${worktree.name}`}
                                tooltip={`New app in ${worktree.name} — ${
                                  usesMacKeyboard ? '⌘P' : 'Ctrl+P'
                                }`}
                                keyShortcuts={
                                  usesMacKeyboard ? 'Meta+P' : 'Control+P'
                                }
                                className="text-zinc-500 hover:bg-transparent hover:text-zinc-100 active:bg-transparent max-[700px]:text-zinc-300 min-[701px]:size-6"
                                onClick={(trigger) =>
                                  onOpenAppDialog(project, worktree, trigger)
                                }
                              >
                                <PlusIcon />
                              </SidebarAction>
                            </div>
                          </div>
                        </ContextMenuTrigger>
                        <ContextMenuContent className="max-w-[min(20rem,var(--radix-context-menu-content-available-width))]">
                          <ContextMenuGroup>
                            <ContextMenuItem
                              onSelect={() => setTitleWorktree(worktree)}
                            >
                              <PencilIcon />
                              Edit title…
                            </ContextMenuItem>
                            <ContextMenuItem
                              onSelect={() => copyText(worktree.id)}
                            >
                              <DocumentDuplicateIcon />
                              Copy tree ID
                            </ContextMenuItem>
                            {project.worktrees.some(
                              (candidate) =>
                                candidate.id === worktree.originWorktreeId
                            ) ? (
                              <ContextMenuItem
                                onSelect={() =>
                                  selectWorktree(
                                    project.worktrees.find(
                                      (candidate) =>
                                        candidate.id ===
                                        worktree.originWorktreeId
                                    )!
                                  )
                                }
                              >
                                <ArrowUturnLeftIcon />
                                Go to origin tree
                              </ContextMenuItem>
                            ) : null}
                          </ContextMenuGroup>
                          {worktree.decorations.length &&
                          globalThis.matchMedia?.('(pointer: coarse)')
                            .matches ? (
                            <>
                              <ContextMenuSeparator />
                              <ContextMenuGroup>
                                {sortTreeDecorations(worktree.decorations).map(
                                  (decoration) => (
                                    <ContextMenuItem
                                      key={decoration.key}
                                      disabled={!decoration.url}
                                      className="data-[disabled]:opacity-100"
                                      onSelect={() =>
                                        onOpenBrowserUrl(
                                          project,
                                          worktree,
                                          decoration.url!
                                        )
                                      }
                                    >
                                      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                                        <TreeDecorationLabel
                                          decoration={decoration}
                                          className="text-sm"
                                        />
                                        <span className="line-clamp-2 text-[0.8125rem]/4.5 text-zinc-400 wrap-anywhere">
                                          {decoration.title}
                                        </span>
                                      </span>
                                    </ContextMenuItem>
                                  )
                                )}
                              </ContextMenuGroup>
                            </>
                          ) : null}
                          {worktree.kind === 'linked' ? (
                            <>
                              <ContextMenuSeparator />
                              <ContextMenuGroup>
                                <ContextMenuItem
                                  variant="destructive"
                                  disabled={
                                    project.availability.state ===
                                      'unavailable' ||
                                    Boolean(pendingRemovals[worktree.id])
                                  }
                                  onSelect={() => {
                                    void prepareRemoval(
                                      worktree,
                                      document.getElementById(
                                        `worktree-${worktree.id}`
                                      )!
                                    )
                                  }}
                                >
                                  <TrashIcon />
                                  {project.availability.state === 'unavailable'
                                    ? 'Git repository unavailable'
                                    : pendingRemovals[worktree.id]
                                      ? 'Preparing removal…'
                                      : 'Remove tree…'}
                                </ContextMenuItem>
                              </ContextMenuGroup>
                            </>
                          ) : null}
                        </ContextMenuContent>
                      </ContextMenu>
                    )}
                    <SidebarMenuSub
                      className={cn(
                        cn(
                          'terminal-list mx-0 gap-px border-l-0 px-0 min-[701px]:gap-px',
                          project.kind !== 'folder' &&
                            'ml-[1.375rem] min-[701px]:ml-5'
                        )
                      )}
                      aria-label={`${worktree.name} workspace items`}
                    >
                      <ReorderableItems
                        items={
                          workspaceTrees.get(worktree.id)?.visibleItems ?? []
                        }
                        orientation="vertical"
                        onReorder={(visibleOrderedIds) => {
                          const tree = workspaceTrees.get(worktree.id)

                          const allIds =
                            tree?.allItems.map((item) => item.id) ?? []

                          const fullOrderedIds = [
                            ...visibleOrderedIds,
                            ...allIds.filter(
                              (id) => !visibleOrderedIds.includes(id)
                            )
                          ]

                          terminalWorkspaceLayouts.update(
                            worktree.id,
                            worktreeWorkspaceLeaves(worktree),
                            (layout) =>
                              reorderWorkspaceLayout(layout, fullOrderedIds)
                          )

                          const terminalIdSet = new Set(
                            worktree.terminals.map((terminal) => terminal.id)
                          )

                          const nextTerminalIds = fullOrderedIds.filter((id) =>
                            terminalIdSet.has(id)
                          )

                          const currentTerminalIds = worktree.terminals.map(
                            (terminal) => terminal.id
                          )

                          if (
                            nextTerminalIds.length ===
                              currentTerminalIds.length &&
                            nextTerminalIds.some(
                              (id, index) => id !== currentTerminalIds[index]
                            )
                          ) {
                            reorderTerminals(worktree, nextTerminalIds)
                          }

                          const currentAppIds = worktree.workspaceItems
                            .filter(
                              (candidate) => candidate.kind !== 'terminal'
                            )
                            .map((candidate) => candidate.id)

                          const appIdSet = new Set(currentAppIds)

                          const nextAppIds = fullOrderedIds.filter((id) =>
                            appIdSet.has(id)
                          )

                          if (
                            nextAppIds.length === currentAppIds.length &&
                            nextAppIds.some(
                              (id, index) => id !== currentAppIds[index]
                            )
                          ) {
                            reorderTools(worktree, nextAppIds)
                          }
                        }}
                        onDragMove={(item, clientX, clientY) =>
                          terminalLayoutDrag.update(
                            item satisfies WorkspaceDragItem,
                            clientX,
                            clientY
                          )
                        }
                        onDragEnd={(item, clientX, clientY) =>
                          terminalLayoutDrag.finish(
                            item satisfies WorkspaceDragItem,
                            clientX,
                            clientY
                          )
                        }
                        onDragCancel={() => terminalLayoutDrag.cancel()}
                      >
                        {(item, itemProps, handleProps) => {
                          const workspaceTree = workspaceTrees.get(worktree.id)
                          const visibleItems = workspaceTree?.visibleItems ?? []
                          const visibleIndex = visibleItems.indexOf(item)

                          const shortcutIndex =
                            selectedWorktree?.id === worktree.id &&
                            visibleIndex >= 0 &&
                            visibleIndex < 9
                              ? visibleIndex + 1
                              : null

                          const splitMember = workspaceTree?.splitMembers.get(
                            item.id
                          )

                          const inActiveSplit =
                            workspaceTree?.activeSplitMemberIds.has(item.id) ??
                            false

                          const canSplitWithCurrent =
                            selectedWorktree?.id === worktree.id &&
                            selectedItemId !== null &&
                            selectedItemId !== item.id &&
                            !inActiveSplit

                          const isSelected = selectedItemId === item.id

                          const depth = workspaceTree?.depths.get(item.id) ?? 0

                          const childCount =
                            workspaceTree?.childCounts.get(item.id) ?? 0

                          const childrenCollapsed = collapsedTerminalIds.has(
                            item.id
                          )

                          const runningChildren =
                            workspaceTree?.runningDescendants.get(item.id) ?? 0

                          if (item.kind === 'app') {
                            const { app } = item

                            const title =
                              app.kind === 'web'
                                ? (webAppRuntimeTitles[app.id] ?? app.title)
                                : app.title

                            const isBrowserLoading =
                              app.kind === 'browser' &&
                              Boolean(browserAppLoading[app.id])

                            const favicon =
                              app.kind === 'browser'
                                ? (browserAppFavicons[app.id] ?? null)
                                : null

                            return (
                              <SidebarMenuSubItem
                                key={app.id}
                                {...itemProps}
                                style={{
                                  ...itemProps.style,
                                  marginLeft: `${depth * 0.875}rem`
                                }}
                                className={cn(
                                  'group/terminal relative min-w-0',
                                  splitMember && 'terminal-split-tree-member',
                                  splitMember === 'first' &&
                                    'terminal-split-tree-first',
                                  splitMember === 'last' &&
                                    'terminal-split-tree-last'
                                )}
                              >
                                <ContextMenu>
                                  <ContextMenuTrigger asChild>
                                    <SidebarMenuSubButton
                                      asChild
                                      isActive={isSelected}
                                    >
                                      <Button
                                        variant="ghost"
                                        type="button"
                                        className={cn(
                                          'terminal-row grid h-auto min-h-8 max-[700px]:h-auto w-full min-w-0 grid-cols-[1rem_minmax(0,1fr)_2rem] gap-1.5 rounded-md px-2 py-1 text-left text-[0.8125rem]/4 font-normal min-[701px]:min-h-7 min-[701px]:grid-cols-[1rem_minmax(0,1fr)_1.75rem] min-[701px]:gap-1.5 min-[701px]:py-0 min-[701px]:text-[0.8125rem]/4',
                                          isSelected
                                            ? 'selected bg-accent-400/12! text-accent-50 active:bg-accent-400/18!'
                                            : 'text-zinc-400 hover:bg-white/3 hover:text-zinc-200'
                                        )}
                                        onClick={() => selectApp(app)}
                                        onMouseDown={(event) => {
                                          // EXTERNAL: A pointer click on iPadOS blurs focus mid-switch.
                                          event.preventDefault()
                                        }}
                                        onAuxClick={(event) => {
                                          if (event.button !== 1) {
                                            return
                                          }

                                          event.preventDefault()
                                          closeApp(app)
                                        }}
                                        aria-label={`${title}, ${app.kind === 'browser' ? 'browser tab' : 'web app'}`}
                                        aria-keyshortcuts={[
                                          shortcutIndex
                                            ? `Meta+${shortcutIndex}`
                                            : null,
                                          usesMacKeyboard
                                            ? 'Meta+Shift+ArrowUp Meta+Shift+ArrowDown'
                                            : 'Control+Shift+ArrowUp Control+Shift+ArrowDown'
                                        ]
                                          .filter(Boolean)
                                          .join(' ')}
                                        {...handleProps}
                                      >
                                        {app.kind === 'browser' ? (
                                          isBrowserLoading ? (
                                            <BrowserAppLoadingIcon />
                                          ) : (
                                            <BrowserAppFavicon url={favicon} />
                                          )
                                        ) : (
                                          <WebAppIcon
                                            icon={app.icon}
                                            className="size-4! min-[701px]:size-3.5!"
                                          />
                                        )}
                                        <span
                                          className="truncate"
                                          aria-hidden="true"
                                        >
                                          <bdi dir="ltr">{title}</bdi>
                                        </span>
                                        <span aria-hidden="true" />
                                      </Button>
                                    </SidebarMenuSubButton>
                                  </ContextMenuTrigger>
                                  <div className="absolute inset-y-0 right-0 z-10 flex items-center opacity-0 group-hover/terminal:opacity-100 group-focus-within/terminal:opacity-100 max-[700px]:opacity-100">
                                    {splitMember ? (
                                      <SidebarAction
                                        label={`Disconnect ${title} from split`}
                                        tooltipSide="right"
                                        tooltip="Disconnect from split"
                                        className="text-zinc-500 hover:bg-transparent hover:text-zinc-200 active:bg-transparent max-[700px]:hidden"
                                        onClick={() =>
                                          disconnectItemFromSplit(
                                            worktree,
                                            app.id
                                          )
                                        }
                                      >
                                        <LinkSlashIcon />
                                      </SidebarAction>
                                    ) : canSplitWithCurrent ? (
                                      <SidebarAction
                                        label={`Split ${title} right`}
                                        tooltipSide="right"
                                        tooltip="Split right"
                                        className="text-zinc-500 hover:bg-transparent hover:text-zinc-200 active:bg-transparent max-[700px]:hidden"
                                        onClick={() =>
                                          splitItemIntoCurrent(
                                            worktree,
                                            item,
                                            'right'
                                          )
                                        }
                                      >
                                        <Columns2Icon />
                                      </SidebarAction>
                                    ) : null}
                                    <SidebarAction
                                      label={`Close ${title}`}
                                      tooltipSide="right"
                                      tooltip={
                                        app.kind === 'browser'
                                          ? 'Close browser tab'
                                          : 'Close app'
                                      }
                                      className="text-zinc-500 hover:bg-transparent hover:text-zinc-200 active:bg-transparent"
                                      onClick={(trigger) =>
                                        closeApp(app, trigger)
                                      }
                                    >
                                      <XMarkIcon />
                                    </SidebarAction>
                                  </div>
                                  <ContextMenuContent>
                                    <ContextMenuGroup>
                                      {canSplitWithCurrent ? (
                                        <>
                                          <ContextMenuItem
                                            onSelect={() =>
                                              splitItemIntoCurrent(
                                                worktree,
                                                item,
                                                'right'
                                              )
                                            }
                                          >
                                            <Columns2Icon />
                                            Split right
                                          </ContextMenuItem>
                                          <ContextMenuItem
                                            onSelect={() =>
                                              splitItemIntoCurrent(
                                                worktree,
                                                item,
                                                'down'
                                              )
                                            }
                                          >
                                            <Rows2Icon />
                                            Split down
                                          </ContextMenuItem>
                                        </>
                                      ) : null}
                                      {splitMember ? (
                                        <ContextMenuItem
                                          onSelect={() =>
                                            disconnectItemFromSplit(
                                              worktree,
                                              app.id
                                            )
                                          }
                                        >
                                          <LinkSlashIcon />
                                          Disconnect from split
                                        </ContextMenuItem>
                                      ) : null}
                                      <ContextMenuItem
                                        onSelect={() => copyText(app.id)}
                                      >
                                        <DocumentDuplicateIcon />
                                        Copy app ID
                                      </ContextMenuItem>
                                    </ContextMenuGroup>
                                    <ContextMenuSeparator />
                                    <ContextMenuGroup>
                                      <ContextMenuItem
                                        variant="destructive"
                                        onSelect={() => closeApp(app)}
                                      >
                                        <XMarkIcon />
                                        {app.kind === 'browser'
                                          ? 'Close browser tab'
                                          : 'Close app'}
                                      </ContextMenuItem>
                                    </ContextMenuGroup>
                                  </ContextMenuContent>
                                </ContextMenu>
                              </SidebarMenuSubItem>
                            )
                          }

                          const { terminal } = item

                          const title = terminalTitleInTree(
                            terminalDisplayTitle(
                              runtimeTitles.get(terminal.id),
                              terminal.name
                            ),
                            worktree.path
                          )

                          const attention =
                            terminalAttention.get(terminal.id) ?? null

                          const needsAttention = attention !== null

                          const readAttention = needsAttention
                            ? null
                            : (terminalSessions
                                .getAttentionMetadataSnapshot()
                                .get(terminal.id) ?? null)

                          const activity = terminalActivity.get(terminal.id)

                          const working =
                            activity?.state === 'working' && !needsAttention

                          const status = [
                            activity
                              ? terminalActivityLabel(activity)
                              : terminal.status,
                            needsAttention ? 'needs attention' : null
                          ]
                            .filter(Boolean)
                            .join(', ')

                          return (
                            <SidebarMenuSubItem
                              key={terminal.id}
                              {...itemProps}
                              style={{
                                ...itemProps.style,
                                marginLeft: `${depth * 0.875}rem`
                              }}
                              className={cn(
                                'group/terminal relative min-w-0',
                                splitMember && 'terminal-split-tree-member',
                                splitMember === 'first' &&
                                  'terminal-split-tree-first',
                                splitMember === 'last' &&
                                  'terminal-split-tree-last'
                              )}
                            >
                              <ContextMenu>
                                <ContextMenuTrigger asChild>
                                  <SidebarMenuSubButton
                                    asChild
                                    isActive={isSelected}
                                  >
                                    <Button
                                      variant="ghost"
                                      type="button"
                                      className={cn(
                                        'terminal-row grid h-auto min-h-8 max-[700px]:h-auto w-full min-w-0 grid-cols-[1rem_minmax(0,1fr)_2rem] gap-1.5 rounded-md px-2 py-1 text-left text-[0.8125rem]/4 font-normal min-[701px]:min-h-7 min-[701px]:grid-cols-[1rem_minmax(0,1fr)_1.75rem] min-[701px]:gap-1.5 min-[701px]:py-0 min-[701px]:text-[0.8125rem]/4',
                                        childCount > 0 &&
                                          'grid-cols-[1rem_minmax(0,1fr)_4.25rem] min-[701px]:grid-cols-[1rem_minmax(0,1fr)_3.75rem]',
                                        isSelected
                                          ? 'selected bg-accent-400/12! text-accent-50 active:bg-accent-400/18!'
                                          : 'text-zinc-400 hover:bg-white/3 hover:text-zinc-200'
                                      )}
                                      onClick={() => selectTerminal(terminal)}
                                      onMouseDown={(event) => {
                                        // EXTERNAL: A pointer click on iPadOS blurs the terminal and drops the keyboard mid-switch.
                                        event.preventDefault()
                                      }}
                                      onAuxClick={(event) => {
                                        if (event.button !== 1) {
                                          return
                                        }

                                        event.preventDefault()
                                        closeTerminal(terminal)
                                      }}
                                      aria-label={`${title}, ${status}`}
                                      aria-keyshortcuts={[
                                        shortcutIndex
                                          ? `Meta+${shortcutIndex}`
                                          : null,
                                        'Alt+Shift+ArrowUp',
                                        'Alt+Shift+ArrowDown',
                                        usesMacKeyboard
                                          ? 'Meta+Shift+ArrowUp Meta+Shift+ArrowDown'
                                          : 'Control+Shift+ArrowUp Control+Shift+ArrowDown'
                                      ]
                                        .filter(Boolean)
                                        .join(' ')}
                                      {...handleProps}
                                    >
                                      <TerminalStatusIcon
                                        program={
                                          terminalPrograms.get(terminal.id) ??
                                          null
                                        }
                                        activity={activity ?? null}
                                        attention={attention}
                                        exited={terminal.status === 'exited'}
                                        className="size-4! min-[701px]:size-3.5!"
                                      />
                                      <span
                                        className={cn(
                                          'truncate',
                                          /^[~/]/u.test(title) &&
                                            '[direction:rtl] text-left',
                                          working && 'text-accent-300',
                                          attention &&
                                            terminalAttentionColor(attention)
                                        )}
                                        aria-hidden="true"
                                      >
                                        <bdi dir="ltr">{title}</bdi>
                                      </span>
                                      <span aria-hidden="true" />
                                    </Button>
                                  </SidebarMenuSubButton>
                                </ContextMenuTrigger>
                                {childCount > 0 ? (
                                  <div
                                    className={cn(
                                      'absolute inset-y-0 right-8 z-10 flex items-center min-[701px]:right-6',
                                      (splitMember || canSplitWithCurrent) &&
                                        'min-[701px]:group-hover/terminal:right-12 min-[701px]:group-focus-within/terminal:right-12'
                                    )}
                                  >
                                    <SidebarAction
                                      label={`${childrenCollapsed ? 'Show' : 'Hide'} ${childCount} ${childCount === 1 ? 'terminal' : 'terminals'} started by ${title}`}
                                      tooltipSide="right"
                                      tooltip={
                                        childrenCollapsed
                                          ? `Show started terminals${runningChildren ? ` — ${runningChildren} running` : ''}`
                                          : 'Hide started terminals'
                                      }
                                      className={cn(
                                        'w-auto gap-0.5 px-1 text-[0.6875rem] text-zinc-500 tabular-nums hover:bg-transparent hover:text-zinc-200 active:bg-transparent',
                                        childrenCollapsed &&
                                          runningChildren > 0 &&
                                          'text-accent-300'
                                      )}
                                      onClick={() =>
                                        toggleTerminalChildren(terminal.id)
                                      }
                                    >
                                      {childrenCollapsed ? (
                                        <ChevronRightIcon />
                                      ) : (
                                        <ChevronDownIcon />
                                      )}
                                      {childCount}
                                    </SidebarAction>
                                  </div>
                                ) : null}
                                <div className="absolute inset-y-0 right-0 z-10 flex items-center opacity-0 group-hover/terminal:opacity-100 group-focus-within/terminal:opacity-100 max-[700px]:opacity-100">
                                  {splitMember ? (
                                    <SidebarAction
                                      label={`Disconnect ${title} from split`}
                                      tooltipSide="right"
                                      tooltip="Disconnect from split"
                                      className="text-zinc-500 hover:bg-transparent hover:text-zinc-200 active:bg-transparent max-[700px]:hidden"
                                      onClick={() =>
                                        disconnectItemFromSplit(
                                          worktree,
                                          terminal.id
                                        )
                                      }
                                    >
                                      <LinkSlashIcon />
                                    </SidebarAction>
                                  ) : canSplitWithCurrent ? (
                                    <SidebarAction
                                      label={`Split ${title} right`}
                                      tooltipSide="right"
                                      tooltip="Split right"
                                      className="text-zinc-500 hover:bg-transparent hover:text-zinc-200 active:bg-transparent max-[700px]:hidden"
                                      onClick={() =>
                                        splitItemIntoCurrent(
                                          worktree,
                                          item,
                                          'right'
                                        )
                                      }
                                    >
                                      <Columns2Icon />
                                    </SidebarAction>
                                  ) : null}
                                  <SidebarAction
                                    label={`Close ${title}`}
                                    tooltipSide="right"
                                    tooltip="Close terminal"
                                    className="text-zinc-500 hover:bg-transparent hover:text-zinc-200 active:bg-transparent"
                                    onClick={() => closeTerminal(terminal)}
                                  >
                                    <XMarkIcon />
                                  </SidebarAction>
                                </div>
                                <ContextMenuContent>
                                  <ContextMenuGroup>
                                    {canSplitWithCurrent ? (
                                      <>
                                        <ContextMenuItem
                                          onSelect={() =>
                                            splitItemIntoCurrent(
                                              worktree,
                                              item,
                                              'right'
                                            )
                                          }
                                        >
                                          <Columns2Icon />
                                          Split right
                                        </ContextMenuItem>
                                        <ContextMenuItem
                                          onSelect={() =>
                                            splitItemIntoCurrent(
                                              worktree,
                                              item,
                                              'down'
                                            )
                                          }
                                        >
                                          <Rows2Icon />
                                          Split down
                                        </ContextMenuItem>
                                      </>
                                    ) : null}
                                    {splitMember ? (
                                      <ContextMenuItem
                                        onSelect={() =>
                                          disconnectItemFromSplit(
                                            worktree,
                                            terminal.id
                                          )
                                        }
                                      >
                                        <LinkSlashIcon />
                                        Disconnect from split
                                      </ContextMenuItem>
                                    ) : null}
                                    {readAttention ? (
                                      <ContextMenuItem
                                        onSelect={() => {
                                          void terminalSessions
                                            .markAttentionUnread(
                                              terminal.id,
                                              readAttention.sequence
                                            )
                                            .catch((error) => {
                                              notifyError(error, {
                                                operation: `mark terminal “${title}” as unread`
                                              })
                                            })
                                        }}
                                      >
                                        <EnvelopeIcon />
                                        Mark as unread
                                      </ContextMenuItem>
                                    ) : null}
                                    {project.isHome ? (
                                      <ContextMenuItem
                                        onSelect={() =>
                                          makeProjectFromTerminal(terminal)
                                        }
                                      >
                                        <FolderPlusIcon />
                                        Make project from this folder
                                      </ContextMenuItem>
                                    ) : null}
                                    <ContextMenuItem
                                      onSelect={() => copyText(terminal.id)}
                                    >
                                      <DocumentDuplicateIcon />
                                      Copy terminal ID
                                    </ContextMenuItem>
                                  </ContextMenuGroup>
                                  <ContextMenuSeparator />
                                  <ContextMenuGroup>
                                    <ContextMenuItem
                                      variant="destructive"
                                      onSelect={() => closeTerminal(terminal)}
                                    >
                                      <XMarkIcon />
                                      Close terminal
                                    </ContextMenuItem>
                                  </ContextMenuGroup>
                                </ContextMenuContent>
                              </ContextMenu>
                            </SidebarMenuSubItem>
                          )
                        }}
                      </ReorderableItems>
                    </SidebarMenuSub>
                    {project.kind === 'folder' ||
                    !(workspaceTrees.get(worktree.id)?.allItems.length ?? 0) ? (
                      <SidebarMenuButton asChild>
                        <Button
                          type="button"
                          variant="ghost"
                          className={cn(
                            'h-auto min-h-8 max-[700px]:h-auto w-full justify-start gap-1 px-2 py-1 text-[0.8125rem]/4 font-normal min-[701px]:text-sm/5 text-zinc-500 hover:bg-white/5 hover:text-zinc-100 min-[701px]:min-h-8 min-[701px]:py-0.5',
                            project.kind !== 'folder' &&
                              'ml-[1.375rem] w-[calc(100%-1.375rem)] min-[701px]:ml-5 min-[701px]:w-[calc(100%-1.25rem)] min-[701px]:min-h-7 min-[701px]:text-[0.8125rem]/4'
                          )}
                          aria-keyshortcuts={
                            usesMacKeyboard ? 'Meta+P' : 'Control+P'
                          }
                          title={`New app — ${usesMacKeyboard ? '⌘P' : 'Ctrl+P'}`}
                          onClick={(event) =>
                            onOpenAppDialog(
                              project,
                              worktree,
                              event.currentTarget
                            )
                          }
                        >
                          <PlusIcon className="min-[701px]:size-3.5!" />
                          <span>New app</span>
                        </Button>
                      </SidebarMenuButton>
                    ) : null}
                  </SidebarMenuItem>
                ))}
                {!selectedWorktree && project.kind !== 'folder' ? (
                  <SidebarMenuItem className="min-w-0">
                    <SidebarMenuButton asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        className="h-auto min-h-8 max-[700px]:h-auto w-full justify-start gap-1 px-2 py-1 text-[0.8125rem]/4 font-normal min-[701px]:text-sm/5 text-zinc-500 hover:bg-white/5 hover:text-zinc-100 min-[701px]:min-h-8 min-[701px]:py-0.5"
                        aria-label="New app"
                        onClick={(event) =>
                          onOpenAppDialog(project, null, event.currentTarget)
                        }
                      >
                        <PlusIcon className="min-[701px]:size-3.5!" />
                        <span>New app</span>
                      </Button>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                ) : null}
                {pendingWorktrees
                  .filter((pending) => pending.projectId === project.id)
                  .map((pending) => (
                    <SidebarMenuItem key={pending.id} className="min-w-0">
                      <WorktreeShell
                        name={pending.pendingTitle ?? pending.typedName}
                        title={`Creating ${pending.typedName}`}
                        pending
                        icon={
                          <TreeIcon className="tree-icon-growing size-4 shrink-0 text-accent-400 min-[701px]:size-3.5!" />
                        }
                      />
                    </SidebarMenuItem>
                  ))}
                {project.kind === 'repository' ? (
                  <SidebarMenuItem className="min-w-0">
                    <SidebarMenuButton asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        className="h-auto min-h-8 max-[700px]:h-auto w-full justify-start gap-1 px-2 py-1 text-[0.8125rem]/4 font-normal min-[701px]:text-sm/5 text-zinc-500 hover:bg-white/5 hover:text-zinc-100 min-[701px]:min-h-8 min-[701px]:py-0.5"
                        disabled={project.availability.state === 'unavailable'}
                        aria-keyshortcuts={
                          newWorktreeShortcut
                            ? desktopBridge?.platform === 'darwin'
                              ? 'Meta+N'
                              : 'Control+N'
                            : undefined
                        }
                        title={
                          newWorktreeShortcut
                            ? `New tree — ${newWorktreeShortcut}`
                            : undefined
                        }
                        onClick={(event) =>
                          onOpenWorktreeDialog(project, event.currentTarget)
                        }
                      >
                        <PlusIcon className="min-[701px]:size-3.5!" />
                        <span>New tree</span>
                        {newWorktreeShortcut ? (
                          <kbd
                            className="ml-auto font-sans text-[0.6875rem] text-zinc-500"
                            aria-hidden="true"
                          >
                            {newWorktreeShortcut}
                          </kbd>
                        ) : null}
                      </Button>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                ) : null}
              </SidebarMenu>
            </div>
          ))}
      </div>
      {titleWorktree ? (
        <WorktreeTitleDialog
          worktree={titleWorktree}
          onClose={() => setTitleWorktree(null)}
        />
      ) : null}
    </nav>
  )
}
