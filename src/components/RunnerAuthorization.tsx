import type { RunnerMode } from '../services/runnerService';

export const runnerModeNames: Record<RunnerMode, string> = { plan: '只读规划', edit: '逐次审批编辑', autoEdit: '自动批准编辑' };
export const autoEditAction = '授权自动编辑和执行命令并派发';
export const editNotice = '文件编辑、Bash 终端命令、设备远程 MCP 和 Managed MCP 调用均需逐次确认。';

export function AutoEditNotice({ repoName }: { repoName?: string }) {
  return <>本任务及后续追问将自动批准 <strong>{repoName}</strong> 的文件编辑和 Bash 终端命令，以及勾选的 MCP 服务调用，不再逐次询问。命令可访问工作树外的文件和网络，MCP 可能向外部服务发送数据或修改业务数据，输出会发送给模型。仅用于可信仓库和服务。</>;
}
