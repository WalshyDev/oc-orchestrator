import type { OpenCodeMajor } from './opencode'

export interface SessionListEntry {
  id: string
  runtimeMajor?: OpenCodeMajor
  upgradeFromV1?: boolean
  title: string
  directory: string
  createdAt: number
  updatedAt: number
}

export interface SessionListPage {
  sessions: SessionListEntry[]
  hasMore: boolean
}
