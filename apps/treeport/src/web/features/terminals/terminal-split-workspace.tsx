import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode
} from 'react'
import type { BrowserApp } from '#protocol/browser'
import type { TerminalRecord } from '#protocol/terminal'
import type { WebApp } from '@treeport/app-sdk'
import type { WorktreeRecord } from '#protocol/worktree'
import { useSidebar } from '../../components/ui/sidebar'
import { cn } from '../../lib/utils'
import { TerminalView } from '../../terminal-view'
import {
  terminalLayoutDrag,
  type TerminalLayoutDragSnapshot
} from './terminal-layout-drag'
import {
  layoutPaneRects,
  normalizeTerminalWorkspaceLayout,
  splitTerminalInLayout,
  terminalIdsInLayoutNode,
  terminalWorkspaceLayouts,
  updateTerminalSplitRatio,
  worktreeWorkspaceLeaves,
  type TerminalSplitDirection,
  type TerminalWorkspaceLayout,
  type TerminalWorkspaceLayoutNode,
  type WorkspaceLayoutLeaf
} from './terminal-workspace-layout'

const DEFAULT_RATIO = 50
const MIN_RATIO = 20
const MAX_RATIO = 80

interface WorkspaceDropTarget {
  itemId: string
  direction: TerminalSplitDirection
  bounds: DOMRect
}

function clampRatio(value: number): number {
  return Math.round(Math.min(MAX_RATIO, Math.max(MIN_RATIO, value)))
}

function ResizeRail({
  orientation,
  ratio,
  onRatioChange,
  onResizingChange
}: {
  orientation: 'horizontal' | 'vertical'
  ratio: number
  onRatioChange: (ratio: number) => void
  onResizingChange: (resizing: boolean) => void
}) {
  const boundsRef = useRef<DOMRect | null>(null)

  const updateFromPointer = (event: PointerEvent<HTMLDivElement>) => {
    const bounds = boundsRef.current

    if (!bounds) {
      return
    }

    const next =
      orientation === 'vertical'
        ? ((event.clientX - bounds.left) / bounds.width) * 100
        : ((event.clientY - bounds.top) / bounds.height) * 100

    onRatioChange(clampRatio(next))
  }

  const startResize = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) {
      return
    }

    event.preventDefault()
    event.stopPropagation()
    boundsRef.current =
      event.currentTarget.parentElement?.getBoundingClientRect() ?? null
    event.currentTarget.setPointerCapture(event.pointerId)
    onResizingChange(true)
    updateFromPointer(event)
  }

  const stopResize = (event: PointerEvent<HTMLDivElement>) => {
    boundsRef.current = null

    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }

    onResizingChange(false)
  }

  const resizeWithKeyboard = (event: KeyboardEvent<HTMLDivElement>) => {
    const decrement =
      orientation === 'vertical'
        ? event.key === 'ArrowLeft'
        : event.key === 'ArrowUp'

    const increment =
      orientation === 'vertical'
        ? event.key === 'ArrowRight'
        : event.key === 'ArrowDown'

    let next = ratio

    if (decrement) {
      next -= event.shiftKey ? 5 : 2
    } else if (increment) {
      next += event.shiftKey ? 5 : 2
    } else if (event.key === 'Home') {
      next = MIN_RATIO
    } else if (event.key === 'End') {
      next = MAX_RATIO
    } else {
      return
    }

    event.preventDefault()
    event.stopPropagation()
    onRatioChange(clampRatio(next))
  }

  return (
    <div
      className={cn(
        'group/split absolute z-30 touch-none outline-none max-[700px]:hidden',
        orientation === 'vertical'
          ? 'inset-y-0 w-3 -translate-x-1/2 cursor-col-resize'
          : 'inset-x-0 h-3 -translate-y-1/2 cursor-row-resize'
      )}
      style={
        orientation === 'vertical'
          ? { left: `${ratio}%` }
          : { top: `${ratio}%` }
      }
      role="separator"
      aria-label={`Resize workspace ${orientation === 'vertical' ? 'columns' : 'rows'}`}
      aria-orientation={orientation}
      aria-valuemin={MIN_RATIO}
      aria-valuemax={MAX_RATIO}
      aria-valuenow={Math.round(ratio)}
      tabIndex={0}
      onPointerDown={startResize}
      onPointerMove={(event) => boundsRef.current && updateFromPointer(event)}
      onPointerUp={stopResize}
      onPointerCancel={stopResize}
      onKeyDown={resizeWithKeyboard}
      onDoubleClick={() => onRatioChange(DEFAULT_RATIO)}
    >
      <span
        className={cn(
          'absolute bg-white/10 group-hover/split:bg-accent-400/70 group-focus-visible/split:bg-accent-400/70',
          orientation === 'vertical'
            ? 'inset-y-0 left-1/2 w-px -translate-x-1/2 group-hover/split:w-0.5 group-focus-visible/split:w-0.5'
            : 'inset-x-0 top-1/2 h-px -translate-y-1/2 group-hover/split:h-0.5 group-focus-visible/split:h-0.5'
        )}
      />
    </div>
  )
}

export function TerminalSplitWorkspace({
  worktree,
  selectedItemId,
  selectedItemKind,
  loading,
  autoFocusBlocked,
  retainedApps,
  renderApp,
  onSelectTerminal,
  onSelectApp,
  onStatusChange
}: {
  worktree: WorktreeRecord
  selectedItemId: string
  selectedItemKind: 'terminal' | 'app'
  loading: boolean
  autoFocusBlocked: boolean
  retainedApps: Array<BrowserApp | WebApp>
  renderApp: (
    app: BrowserApp | WebApp,
    options: { active: boolean; focused: boolean }
  ) => ReactNode
  onSelectTerminal: (terminal: TerminalRecord) => void
  onSelectApp: (app: BrowserApp | WebApp) => void
  onStatusChange: () => void
}) {
  const workspaceRef = useRef<HTMLElement>(null)
  const { isMobile } = useSidebar()
  const [resizing, setResizing] = useState(false)

  useSyncExternalStore(
    terminalWorkspaceLayouts.subscribe,
    terminalWorkspaceLayouts.getSnapshot,
    terminalWorkspaceLayouts.getSnapshot
  )

  const availableLeaves = worktreeWorkspaceLeaves(worktree)

  const layout = normalizeTerminalWorkspaceLayout(
    terminalWorkspaceLayouts.read(worktree.id),
    availableLeaves
  )

  const terminalsById = new Map(
    worktree.terminals.map((terminal) => [terminal.id, terminal])
  )

  const activeGroupIndex = layout.groups.findIndex((group) =>
    terminalIdsInLayoutNode(group).includes(selectedItemId)
  )

  const fallbackLeaf: WorkspaceLayoutLeaf =
    selectedItemKind === 'terminal'
      ? { type: 'terminal', terminalId: selectedItemId }
      : { type: 'app', appId: selectedItemId }

  const activeGroup: TerminalWorkspaceLayoutNode =
    activeGroupIndex >= 0 ? layout.groups[activeGroupIndex]! : fallbackLeaf

  const paneRects = layoutPaneRects(activeGroup)

  const dragSnapshot = useSyncExternalStore(
    terminalLayoutDrag.subscribe,
    terminalLayoutDrag.getSnapshot,
    terminalLayoutDrag.getSnapshot
  )

  const dropTargetAt = (
    snapshot: TerminalLayoutDragSnapshot
  ): WorkspaceDropTarget | null => {
    const workspace = workspaceRef.current

    if (!workspace || snapshot.item.worktreeId !== worktree.id) {
      return null
    }

    const pane = Array.from(
      workspace.querySelectorAll<HTMLElement>('[data-workspace-pane-id]')
    ).find((candidate) => {
      const bounds = candidate.getBoundingClientRect()

      return (
        snapshot.clientX >= bounds.left &&
        snapshot.clientX <= bounds.right &&
        snapshot.clientY >= bounds.top &&
        snapshot.clientY <= bounds.bottom
      )
    })

    if (!pane) {
      return null
    }

    const itemId = pane.dataset.workspacePaneId

    if (!itemId || itemId === snapshot.item.id) {
      return null
    }

    const bounds = pane.getBoundingClientRect()
    const x = (snapshot.clientX - bounds.left) / bounds.width
    const y = (snapshot.clientY - bounds.top) / bounds.height
    const distances = [x, 1 - x, y, 1 - y]
    const directions = ['left', 'right', 'up', 'down'] as const

    return {
      itemId,
      direction: directions[distances.indexOf(Math.min(...distances))]!,
      bounds
    }
  }

  const activeDrag =
    dragSnapshot?.item.worktreeId === worktree.id ? dragSnapshot : null

  const [dropOverlay, setDropOverlay] = useState<{
    direction: WorkspaceDropTarget['direction']
    style: CSSProperties
  } | null>(null)

  useLayoutEffect(() => {
    const dropTarget = activeDrag ? dropTargetAt(activeDrag) : null
    const workspaceBounds = workspaceRef.current?.getBoundingClientRect()

    if (!dropTarget || !workspaceBounds) {
      setDropOverlay(null)

      return
    }

    const vertical =
      dropTarget.direction === 'left' || dropTarget.direction === 'right'

    setDropOverlay({
      direction: dropTarget.direction,
      style: {
        left:
          dropTarget.bounds.left -
          workspaceBounds.left +
          (dropTarget.direction === 'right' ? dropTarget.bounds.width / 2 : 0),
        top:
          dropTarget.bounds.top -
          workspaceBounds.top +
          (dropTarget.direction === 'down' ? dropTarget.bounds.height / 2 : 0),
        width: vertical ? dropTarget.bounds.width / 2 : dropTarget.bounds.width,
        height: vertical
          ? dropTarget.bounds.height
          : dropTarget.bounds.height / 2
      }
    })
  }, [activeDrag, dropTargetAt])

  const updateLayout = (
    update: (current: TerminalWorkspaceLayout) => TerminalWorkspaceLayout
  ) => terminalWorkspaceLayouts.update(worktree.id, availableLeaves, update)

  useEffect(
    () =>
      terminalLayoutDrag.registerDropHandler((snapshot) => {
        const target = dropTargetAt(snapshot)

        if (!target) {
          return false
        }

        const leaf: WorkspaceLayoutLeaf =
          snapshot.item.kind === 'terminal'
            ? { type: 'terminal', terminalId: snapshot.item.id }
            : { type: 'app', appId: snapshot.item.id }

        updateLayout((current) =>
          splitTerminalInLayout(current, target.itemId, leaf, target.direction)
        )

        if (snapshot.item.kind === 'terminal') {
          onSelectTerminal(snapshot.item.terminal)
        } else {
          onSelectApp(snapshot.item.app)
        }

        return true
      }),
    [dropTargetAt, onSelectApp, onSelectTerminal, updateLayout]
  )

  const updateRatio = (path: readonly number[], ratio: number) => {
    updateLayout((current) => ({
      groups: current.groups.map((group, index) =>
        index === activeGroupIndex
          ? updateTerminalSplitRatio(group, path, ratio)
          : group
      )
    }))
  }

  const renderNode = (
    node: TerminalWorkspaceLayoutNode,
    path: readonly number[]
  ): ReactNode => {
    if (node.type === 'terminal') {
      const terminal = terminalsById.get(node.terminalId)

      if (!terminal) {
        return null
      }

      const active = terminal.id === selectedItemId

      return (
        <div
          key={terminal.id}
          data-workspace-pane-id={terminal.id}
          data-terminal-pane-id={terminal.id}
          className={cn(
            'relative grid min-h-0 min-w-0 grid-rows-[minmax(0,1fr)] overflow-hidden ring-1 ring-inset ring-white/8',
            !active && 'max-[700px]:hidden',
            active && 'max-[700px]:col-start-1 max-[700px]:row-start-1'
          )}
        >
          <TerminalView
            worktree={worktree}
            terminal={terminal}
            loading={loading}
            active={active}
            autoFocusBlocked={autoFocusBlocked || !active}
            onActivate={() => {
              if (!active) {
                onSelectTerminal(terminal)
              }
            }}
            onStatusChange={onStatusChange}
          />
        </div>
      )
    }

    if (node.type === 'app') {
      const focused = node.appId === selectedItemId

      return (
        <div
          key={node.appId}
          data-workspace-pane-id={node.appId}
          data-app-pane-id={node.appId}
          className={cn(
            'relative min-h-0 min-w-0 overflow-hidden ring-1 ring-inset ring-white/8',
            !focused && 'max-[700px]:hidden',
            focused && 'max-[700px]:col-start-1 max-[700px]:row-start-1'
          )}
        />
      )
    }

    const style: CSSProperties =
      node.orientation === 'vertical'
        ? {
            gridTemplateColumns: `${node.ratio}% ${100 - node.ratio}%`,
            gridTemplateRows: 'minmax(0, 1fr)'
          }
        : {
            gridTemplateColumns: 'minmax(0, 1fr)',
            gridTemplateRows: `${node.ratio}% ${100 - node.ratio}%`
          }

    return (
      <div
        key={path.join('.') || 'root'}
        data-terminal-split=""
        className="relative grid min-h-0 min-w-0 overflow-hidden max-[700px]:contents"
        style={style}
      >
        {renderNode(node.first, [...path, 0])}
        {renderNode(node.second, [...path, 1])}
        <ResizeRail
          orientation={node.orientation}
          ratio={node.ratio}
          onRatioChange={(ratio) => updateRatio(path, ratio)}
          onResizingChange={setResizing}
        />
      </div>
    )
  }

  const pointerShieldActive = resizing || Boolean(activeDrag)

  return (
    <main
      ref={workspaceRef}
      className="relative grid min-h-0 min-w-0 overflow-hidden bg-zinc-950"
      aria-label={`${worktree.name} workspace`}
    >
      {dropOverlay ? (
        <div
          className="pointer-events-none absolute z-40 grid place-items-center bg-accent-400/10 p-3 ring-2 ring-inset ring-accent-400"
          style={dropOverlay.style}
          aria-hidden="true"
        >
          <span className="rounded-md bg-zinc-950/90 px-2 py-1 text-xs font-medium text-accent-100 shadow">
            Split {dropOverlay.direction}
          </span>
        </div>
      ) : null}
      {renderNode(activeGroup, [])}
      {retainedApps.map((app) => {
        const rect = paneRects.get(app.id) ?? null
        const focused = app.id === selectedItemId
        const active = isMobile ? focused : rect !== null

        const style: CSSProperties | undefined = active
          ? isMobile
            ? { left: 0, top: 0, width: '100%', height: '100%' }
            : {
                left: `${rect!.left}%`,
                top: `${rect!.top}%`,
                width: `${rect!.width}%`,
                height: `${rect!.height}%`
              }
          : undefined

        return (
          <div
            key={app.id}
            style={style}
            className={
              active
                ? 'absolute z-10 grid min-h-0 min-w-0 grid-rows-[minmax(0,1fr)] overflow-hidden ring-1 ring-inset ring-white/8'
                : 'hidden'
            }
            onPointerDownCapture={() => {
              if (active && !focused) {
                onSelectApp(app)
              }
            }}
          >
            {renderApp(app, { active, focused })}
          </div>
        )
      })}
      {pointerShieldActive ? (
        <div
          className="absolute inset-0 z-20 bg-transparent"
          aria-hidden="true"
        />
      ) : null}
    </main>
  )
}
