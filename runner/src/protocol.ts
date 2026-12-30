export type RunMode = 'plan' | 'edit'

export type RepoAdvertisement = { id: string; name: string; icon?: string }
export type RunnerProfile = { name: string; repos: RepoAdvertisement[]; changed?: boolean; maxConcurrency?: number; toolsVersion?: 1; managedVersion?: 1; handoffVersion?: 1; projectCommandsVersion?: 1 }
export type ProjectQuickCommand = { id: string; scene: 'dispatch' | 'followup'; title: string; prompt: string; pinned: boolean; sortOrder: number }

type ToolBase = { id: string; name: string; enabled: boolean; repoIds: string[] }
export type RunnerTool = ToolBase & (
  | { kind: 'chrome' }
  | { kind: 'http'; url: string }
)

export function concurrencyLimit(value: number | undefined = 3): number {
  if (!Number.isInteger(value) || value < 1 || value > 10) throw new Error('最大并发任务数必须为 1 至 10 的整数。')
  return value
}

export type RunnerConfig = {
  hubUrl: string
  name: string
  repos: Array<{ id: string; name: string; path: string }>
  dataDir?: string
  maxConcurrency?: number
}

export type DeviceCredentials = { deviceId: string; token: string }

export type RunnerEvent = {
  taskId: string
  seq: number
  type: 'text' | 'input' | 'usage' | 'tool' | 'status' | 'approval' | 'worktree' | 'error' | 'result'
  payload: Record<string, unknown>
}

export type ModelGrant = { model: string; token: string }

export type HubCommand =
  | { type: 'hello'; deviceId: string; profileSync?: boolean; repoAppend?: boolean }
  | { type: 'repos_ack'; requestId: string; error?: string }
  | { type: 'profile_ack'; activeTaskId: string | null; activeTaskIds?: string[] }
  | { type: 'tools_sync'; revision: string; tools: RunnerTool[] }
  | { type: 'tools_test'; revision: string; requestId: string; toolId: string }
  | { type: 'input_pending'; taskId: string; runId: string }
  | { type: 'project_commands'; requestId: string; repoId: string }
  | { type: 'command'; commandId: string; action: 'run'; liveInput?: boolean; toolIds?: string[]; managedToolIds?: string[]; taskId: string; repoId: string; prompt: string; mode: RunMode; gateway?: ModelGrant; handoff?: HandoffSnapshot; resumeHandoffId?: string }
  | { type: 'command'; commandId: string; action: 'stop'; taskId: string }
  | HandoffCommand
  | { type: 'handoff_ack'; id: string }
  | { type: 'command'; commandId: string; action: 'approve'; taskId: string; requestId: string; allow: boolean }
  | { type: 'events_ack'; taskId: string; ackSeq: number }

export type HandoffSnapshot = { id: string; repository: string; sha: string }
type HandoffBase = { type: 'handoff'; requestId: string; id: string; taskId: string; repoId: string }
export type HandoffCommand =
  | (HandoffBase & { action: 'inspect' })
  | (HandoffBase & { action: 'publish'; repository: string; fingerprint: string })
  | (HandoffBase & { action: 'prepare'; repository: string; sha: string })

export type HandoffResult = {
  type: 'handoff_result'
  requestId: string
  id: string
  action: HandoffCommand['action']
  result?: { repository: string; head: string; fingerprint: string; files: string[]; commits: string[] } | { sha: string; repository: string } | { ready: true }
  error?: string
}

export type PersistedTask = {
  taskId: string
  repoId: string
  repoBinding?: string
  toolsBinding?: string
  managedBinding?: string
  mode: RunMode
  worktree: string
  handoff?: HandoffSnapshot
  sessionId?: string
  ackSeq: number
  nextSeq: number
  status: 'running' | 'waiting_approval' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
  commandId: string
}

type PairResponse = DeviceCredentials
export type { PairResponse }
