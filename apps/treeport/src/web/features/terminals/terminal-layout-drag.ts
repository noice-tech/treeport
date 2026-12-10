import type { BrowserApp } from '#protocol/browser'
import type { TerminalRecord } from '#protocol/terminal'
import type { WebApp } from '@treeport/app-sdk'

export type WorkspaceDragItem =
  | {
      kind: 'terminal'
      id: string
      worktreeId: string
      terminal: TerminalRecord
    }
  | {
      kind: 'app'
      id: string
      worktreeId: string
      app: BrowserApp | WebApp
    }

export interface TerminalLayoutDragSnapshot {
  item: WorkspaceDragItem
  clientX: number
  clientY: number
}

type DropHandler = (snapshot: TerminalLayoutDragSnapshot) => boolean

class TerminalLayoutDragStore {
  private snapshot: TerminalLayoutDragSnapshot | null = null
  private readonly listeners = new Set<() => void>()
  private dropHandler: DropHandler | null = null

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)

    return () => this.listeners.delete(listener)
  }

  getSnapshot = (): TerminalLayoutDragSnapshot | null => this.snapshot

  update(item: WorkspaceDragItem, clientX: number, clientY: number): void {
    this.snapshot = { item, clientX, clientY }

    for (const listener of this.listeners) {
      listener()
    }
  }

  finish(item: WorkspaceDragItem, clientX: number, clientY: number): boolean {
    const snapshot = { item, clientX, clientY }
    const handled = this.dropHandler?.(snapshot) ?? false
    this.clear()

    return handled
  }

  cancel(): void {
    this.clear()
  }

  registerDropHandler(handler: DropHandler): () => void {
    this.dropHandler = handler

    return () => {
      if (this.dropHandler === handler) {
        this.dropHandler = null
      }
    }
  }

  private clear(): void {
    if (!this.snapshot) {
      return
    }

    this.snapshot = null

    for (const listener of this.listeners) {
      listener()
    }
  }
}

export const terminalLayoutDrag = new TerminalLayoutDragStore()
