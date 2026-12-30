import type { HandoffSnapshot } from './protocol.js'

type PublishedHandoff = HandoffSnapshot & { taskId: string; repoId: string; fingerprint: string; acknowledged?: boolean }
type PreparedHandoff = { taskId: string; repoId: string; repoBinding: string; snapshot: HandoffSnapshot; worktree: string }

export type HandoffState = {
  publications: Record<string, PublishedHandoff>
  preparations: Record<string, PreparedHandoff>
}

export const initialHandoffState = (): HandoffState => ({ publications: {}, preparations: {} })

// Only explicit, static messages may cross the socket. Git stderr can contain credentials.
export class HandoffError extends Error {}

export function handoffErrorMessage(error: unknown): string {
  if (error instanceof HandoffError) return error.message
  if ((error as NodeJS.ErrnoException)?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return '变更集过大，请拆分后交接。'
  return '交接操作失败，请检查本地仓库、Git 权限和网络连接。'
}
