import { z } from 'zod'
import type { WorktreeRecord } from '#protocol/worktree'

export type TerminalSplitDirection = 'left' | 'right' | 'up' | 'down'

export type WorkspaceLayoutLeaf =
  | {
      type: 'terminal'
      terminalId: string
    }
  | {
      type: 'app'
      appId: string
    }

export type TerminalWorkspaceLayoutNode =
  | WorkspaceLayoutLeaf
  | {
      type: 'split'
      orientation: 'horizontal' | 'vertical'
      ratio: number
      first: TerminalWorkspaceLayoutNode
      second: TerminalWorkspaceLayoutNode
    }

export interface TerminalWorkspaceLayout {
  readonly groups: readonly TerminalWorkspaceLayoutNode[]
}

export interface WorkspacePaneRect {
  left: number
  top: number
  width: number
  height: number
}

const DEFAULT_RATIO = 50
const LAYOUT_STORAGE_PREFIX = 'treeport-terminal-workspace-v1:'
const MAX_ITEMS = 128

export function workspaceLayoutLeafId(leaf: WorkspaceLayoutLeaf): string {
  return leaf.type === 'terminal' ? leaf.terminalId : leaf.appId
}

export function worktreeWorkspaceLeaves(
  worktree: WorktreeRecord
): WorkspaceLayoutLeaf[] {
  const terminalIds = new Set(worktree.terminals.map((terminal) => terminal.id))
  const seen = new Set<string>()
  const leaves: WorkspaceLayoutLeaf[] = []

  for (const item of worktree.workspaceItems) {
    if (item.kind === 'terminal') {
      if (terminalIds.has(item.terminalId) && !seen.has(item.terminalId)) {
        seen.add(item.terminalId)
        leaves.push({ type: 'terminal', terminalId: item.terminalId })
      }
    } else if (!seen.has(item.id)) {
      seen.add(item.id)
      leaves.push({ type: 'app', appId: item.id })
    }
  }

  for (const terminal of worktree.terminals) {
    if (!seen.has(terminal.id)) {
      seen.add(terminal.id)
      leaves.push({ type: 'terminal', terminalId: terminal.id })
    }
  }

  return leaves
}

const terminalWorkspaceLayoutNodeSchema: z.ZodType<TerminalWorkspaceLayoutNode> =
  z.lazy(() =>
    z.discriminatedUnion('type', [
      z.object({
        type: z.literal('terminal'),
        terminalId: z.string().min(1).max(128)
      }),
      z.object({
        type: z.literal('app'),
        appId: z.string().min(1).max(128)
      }),
      z.object({
        type: z.literal('split'),
        orientation: z.enum(['horizontal', 'vertical']),
        ratio: z.number().int().min(20).max(80),
        first: terminalWorkspaceLayoutNodeSchema,
        second: terminalWorkspaceLayoutNodeSchema
      })
    ])
  )

const terminalWorkspaceLayoutSchema = z
  .object({
    groups: z.array(terminalWorkspaceLayoutNodeSchema).max(MAX_ITEMS)
  })
  .refine(({ groups }) => {
    const itemIds = groups.flatMap(terminalIdsInLayoutNode)

    return (
      itemIds.length <= MAX_ITEMS && itemIds.length === new Set(itemIds).size
    )
  })

function parseStoredLayout(value: string): TerminalWorkspaceLayout | null {
  try {
    const result = terminalWorkspaceLayoutSchema.safeParse(JSON.parse(value))

    return result.success ? result.data : null
  } catch {
    return null
  }
}

class TerminalWorkspaceLayoutStore {
  private readonly layouts = new Map<string, TerminalWorkspaceLayout | null>()
  private readonly listeners = new Set<() => void>()
  private revision = 0

  constructor() {
    window.addEventListener('storage', (event) => {
      if (event.key === null) {
        this.layouts.clear()
      } else if (event.key.startsWith(LAYOUT_STORAGE_PREFIX)) {
        this.layouts.delete(event.key.slice(LAYOUT_STORAGE_PREFIX.length))
      } else {
        return
      }

      this.emit()
    })
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)

    return () => this.listeners.delete(listener)
  }

  getSnapshot = (): number => this.revision

  read(worktreeId: string): TerminalWorkspaceLayout | null {
    if (this.layouts.has(worktreeId)) {
      return this.layouts.get(worktreeId) ?? null
    }

    let layout: TerminalWorkspaceLayout | null = null

    try {
      const stored = localStorage.getItem(
        `${LAYOUT_STORAGE_PREFIX}${worktreeId}`
      )

      layout = stored ? parseStoredLayout(stored) : null
    } catch {}

    this.layouts.set(worktreeId, layout)

    return layout
  }

  update(
    worktreeId: string,
    availableItems: readonly WorkspaceLayoutLeaf[],
    transform: (layout: TerminalWorkspaceLayout) => TerminalWorkspaceLayout
  ): void {
    const current = normalizeTerminalWorkspaceLayout(
      this.read(worktreeId),
      availableItems
    )

    this.write(worktreeId, transform(current))
  }

  write(worktreeId: string, layout: TerminalWorkspaceLayout): void {
    const serialized = JSON.stringify(layout)

    if (JSON.stringify(this.read(worktreeId)) === serialized) {
      return
    }

    this.layouts.set(worktreeId, layout)

    try {
      localStorage.setItem(`${LAYOUT_STORAGE_PREFIX}${worktreeId}`, serialized)
    } catch {}

    this.emit()
  }

  private emit(): void {
    this.revision += 1

    for (const listener of this.listeners) {
      listener()
    }
  }
}

export const terminalWorkspaceLayouts = new TerminalWorkspaceLayoutStore()

export function terminalIdsInLayoutNode(
  node: TerminalWorkspaceLayoutNode
): string[] {
  return node.type === 'split'
    ? [
        ...terminalIdsInLayoutNode(node.first),
        ...terminalIdsInLayoutNode(node.second)
      ]
    : [workspaceLayoutLeafId(node)]
}

export function normalizeTerminalWorkspaceLayout(
  layout: TerminalWorkspaceLayout | null,
  availableItems: readonly WorkspaceLayoutLeaf[]
): TerminalWorkspaceLayout {
  const availableById = new Map(
    availableItems.map((leaf) => [workspaceLayoutLeafId(leaf), leaf])
  )

  const seen = new Set<string>()

  const normalizeNode = (
    node: TerminalWorkspaceLayoutNode
  ): TerminalWorkspaceLayoutNode | null => {
    if (node.type !== 'split') {
      const id = workspaceLayoutLeafId(node)
      const current = availableById.get(id)

      if (!current || current.type !== node.type || seen.has(id)) {
        return null
      }

      seen.add(id)

      return current
    }

    const first = normalizeNode(node.first)
    const second = normalizeNode(node.second)

    return first && second ? { ...node, first, second } : (first ?? second)
  }

  const groups = (layout?.groups ?? [])
    .map(normalizeNode)
    .filter((group): group is TerminalWorkspaceLayoutNode => group !== null)

  for (const leaf of availableItems) {
    const id = workspaceLayoutLeafId(leaf)

    if (!seen.has(id)) {
      seen.add(id)
      groups.push(leaf)
    }
  }

  return { groups }
}

function findLeafInNode(
  node: TerminalWorkspaceLayoutNode,
  itemId: string
): WorkspaceLayoutLeaf | null {
  if (node.type !== 'split') {
    return workspaceLayoutLeafId(node) === itemId ? node : null
  }

  return (
    findLeafInNode(node.first, itemId) ?? findLeafInNode(node.second, itemId)
  )
}

function removeItemFromNode(
  node: TerminalWorkspaceLayoutNode,
  itemId: string
): TerminalWorkspaceLayoutNode | null {
  if (node.type !== 'split') {
    return workspaceLayoutLeafId(node) === itemId ? null : node
  }

  const first = removeItemFromNode(node.first, itemId)
  const second = removeItemFromNode(node.second, itemId)

  return first && second ? { ...node, first, second } : (first ?? second)
}

function insertItemAtTarget(
  node: TerminalWorkspaceLayoutNode,
  targetItemId: string,
  leaf: WorkspaceLayoutLeaf,
  direction: TerminalSplitDirection
): TerminalWorkspaceLayoutNode {
  if (node.type !== 'split') {
    if (workspaceLayoutLeafId(node) !== targetItemId) {
      return node
    }

    const orientation =
      direction === 'left' || direction === 'right' ? 'vertical' : 'horizontal'

    const before = direction === 'left' || direction === 'up'

    return {
      type: 'split',
      orientation,
      ratio: DEFAULT_RATIO,
      first: before ? leaf : node,
      second: before ? node : leaf
    }
  }

  return {
    ...node,
    first: insertItemAtTarget(node.first, targetItemId, leaf, direction),
    second: insertItemAtTarget(node.second, targetItemId, leaf, direction)
  }
}

export function disconnectTerminalFromLayout(
  layout: TerminalWorkspaceLayout,
  itemId: string
): TerminalWorkspaceLayout {
  const groupIndex = layout.groups.findIndex((group) =>
    terminalIdsInLayoutNode(group).includes(itemId)
  )

  const group = layout.groups[groupIndex]

  if (!group || terminalIdsInLayoutNode(group).length < 2) {
    return layout
  }

  const leaf = findLeafInNode(group, itemId)
  const remaining = removeItemFromNode(group, itemId)

  if (!leaf || !remaining) {
    return layout
  }

  const groups = [...layout.groups]
  groups.splice(groupIndex, 1, remaining, leaf)

  return { groups }
}

export function splitTerminalInLayout(
  layout: TerminalWorkspaceLayout,
  targetItemId: string,
  leaf: WorkspaceLayoutLeaf,
  direction: TerminalSplitDirection
): TerminalWorkspaceLayout {
  const itemId = workspaceLayoutLeafId(leaf)

  if (targetItemId === itemId) {
    return layout
  }

  const groups = layout.groups
    .map((group) => removeItemFromNode(group, itemId))
    .filter((group): group is TerminalWorkspaceLayoutNode => group !== null)

  return {
    groups: groups.map((group) =>
      insertItemAtTarget(group, targetItemId, leaf, direction)
    )
  }
}

export function reorderWorkspaceLayout(
  layout: TerminalWorkspaceLayout,
  orderedItemIds: readonly string[]
): TerminalWorkspaceLayout {
  const rankById = new Map(
    orderedItemIds.map((itemId, index) => [itemId, index])
  )

  const groupRank = (group: TerminalWorkspaceLayoutNode, fallback: number) => {
    let best = Number.POSITIVE_INFINITY

    for (const itemId of terminalIdsInLayoutNode(group)) {
      const rank = rankById.get(itemId)

      if (rank !== undefined && rank < best) {
        best = rank
      }
    }

    return Number.isFinite(best) ? best : orderedItemIds.length + fallback
  }

  return {
    groups: layout.groups
      .map((group, index) => ({ group, rank: groupRank(group, index), index }))
      .sort((left, right) => left.rank - right.rank || left.index - right.index)
      .map((entry) => entry.group)
  }
}

export function updateTerminalSplitRatio(
  node: TerminalWorkspaceLayoutNode,
  path: readonly number[],
  ratio: number
): TerminalWorkspaceLayoutNode {
  if (!path.length || node.type !== 'split') {
    return node.type === 'split' ? { ...node, ratio } : node
  }

  const [side, ...rest] = path

  return side === 0
    ? { ...node, first: updateTerminalSplitRatio(node.first, rest, ratio) }
    : { ...node, second: updateTerminalSplitRatio(node.second, rest, ratio) }
}

export function layoutPaneRects(
  node: TerminalWorkspaceLayoutNode,
  bounds: WorkspacePaneRect = { left: 0, top: 0, width: 100, height: 100 }
): Map<string, WorkspacePaneRect> {
  if (node.type !== 'split') {
    return new Map([[workspaceLayoutLeafId(node), bounds]])
  }

  const firstBounds: WorkspacePaneRect =
    node.orientation === 'vertical'
      ? {
          left: bounds.left,
          top: bounds.top,
          width: (bounds.width * node.ratio) / 100,
          height: bounds.height
        }
      : {
          left: bounds.left,
          top: bounds.top,
          width: bounds.width,
          height: (bounds.height * node.ratio) / 100
        }

  const secondBounds: WorkspacePaneRect =
    node.orientation === 'vertical'
      ? {
          left: bounds.left + firstBounds.width,
          top: bounds.top,
          width: bounds.width - firstBounds.width,
          height: bounds.height
        }
      : {
          left: bounds.left,
          top: bounds.top + firstBounds.height,
          width: bounds.width,
          height: bounds.height - firstBounds.height
        }

  const rects = layoutPaneRects(node.first, firstBounds)

  for (const [id, rect] of layoutPaneRects(node.second, secondBounds)) {
    rects.set(id, rect)
  }

  return rects
}
