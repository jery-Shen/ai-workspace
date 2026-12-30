import { UnauthorizedError } from './authService';

export type RunnerMode = 'plan' | 'edit' | 'autoEdit';
export type RunnerTaskStatus = 'queued' | 'running' | 'waiting_approval' | 'stopping' | 'completed' | 'failed' | 'cancelled';
export type RunnerEventType = 'text' | 'tool' | 'status' | 'approval' | 'worktree' | 'error' | 'result' | 'input' | 'usage';
export interface ContextUsage { used: number; limit?: number; }
export interface PendingMessage { id: string; message: string; imageCount: number; claimed?: boolean; }

export interface RunnerRepo { id: string; name: string; iconVersion?: string; }
export interface RunnerTool {
  id: string;
  kind: 'chrome' | 'http';
  name: string;
  enabled: boolean;
  url?: string;
  repoIds: string[];
}
export interface RunnerDevice {
  id: string;
  name: string;
  online: boolean;
  repos: RunnerRepo[];
  maxConcurrency?: number;
  tools?: RunnerTool[];
  toolsSupported?: boolean;
  toolsSynced?: boolean;
  managedSupported?: boolean;
  handoffSupported?: boolean;
}
export interface RunnerQuickCommand { id: string; title: string; prompt: string; }
export interface ManagedTool { id: string; name: string; }
export interface PendingApproval { requestId: string; toolName: string; input: unknown; }
export interface RunnerTask {
  id: string;
  deviceId: string;
  repoId: string;
  prompt: string;
  mode: RunnerMode;
  model?: string;
  status: RunnerTaskStatus;
  createdAt: string | number;
  updatedAt: string | number;
  pendingApproval?: PendingApproval;
  pendingMessages?: PendingMessage[];
  usage?: ContextUsage;
  worktree?: string;
  error?: string;
  lastSeq: number;
  imageCount?: number;
  toolIds?: string[];
  managedToolIds?: string[];
  handoffId?: string;
}

export type HandoffKind = 'self' | 'development' | 'testing';
export type HandoffStatus = 'publishing' | 'pending' | 'accepting' | 'accepted' | 'rejected' | 'cancelled' | 'failed';
export interface HandoffUser { id: string; name: string; email?: string; avatar?: string; }
export interface HandoffPreview { id: string; repository: string; head: string; fingerprint: string; files: string[]; commits: string[]; branch: string; }
export interface Handoff {
  id: string;
  kind: HandoffKind;
  sender: HandoffUser;
  recipient: HandoffUser;
  outgoing: boolean;
  incoming: boolean;
  summary: string;
  repository: string;
  branch: string;
  sha?: string;
  status: HandoffStatus;
  error?: string;
  createdAt: string;
  updatedAt: string;
  sourceTaskId?: string;
  sourceDeviceId?: string;
  targetTaskId?: string;
}
export interface RunnerEvent { taskId: string; seq: number; type: RunnerEventType; payload: unknown; }
export interface Pairing { code: string; expiresAt: string | number; }
export interface RunnerDevicesResponse {
  devices: RunnerDevice[];
  modelGateway?: boolean;
  imageInput?: boolean;
  autoEdit?: boolean;
}

async function request<T>(path: string, init: RequestInit = {}, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/api/runner${path}`, {
    ...init,
    credentials: 'same-origin',
    signal,
    headers: { 'Content-Type': 'application/json', ...init.headers },
  });
  if (response.status === 401) throw new UnauthorizedError();
  const body = await response.json().catch(() => ({})) as { error?: unknown } & T;
  if (!response.ok) throw new Error(typeof body.error === 'string' ? body.error : '本机编码服务请求失败');
  return body;
}

export const createPairing = (signal?: AbortSignal) => request<Pairing>('/pairings', { method: 'POST', body: '{}' }, signal);
export const removeRunnerDevice = (deviceId: string) => request<{ deleted: true }>(`/devices/${encodeURIComponent(deviceId)}`, { method: 'DELETE' });
export async function listRunnerDevices(signal?: AbortSignal) {
  const data = await request<RunnerDevicesResponse>('/devices', {}, signal);
  if (data?.modelGateway !== true) throw new Error('当前网站后端未启用 Runner 模型网关。请更新并重启工作台后端（本地开发需重启项目根目录的 npm start）。');
  if (!Array.isArray(data.devices)) throw new Error('设备列表格式异常，请稍后重试。');
  return data;
}
export async function listRunnerTasks(signal?: AbortSignal) {
  const data = await request<{ tasks: RunnerTask[] }>('/tasks', {}, signal);
  if (!Array.isArray(data?.tasks)) throw new Error('任务列表格式异常，请稍后重试。');
  return data;
}
export type RunnerCommandScene = 'dispatch' | 'followup';
export interface RunnerCommandProject { deviceId: string; repoId: string; name: string; }
export interface RunnerProjectCommand extends RunnerQuickCommand { pinned: boolean; sortOrder: number; }
export type RunnerProjectCommandStatus = 'ready' | 'invalid' | 'offline' | 'unsupported' | 'unavailable';
type CommandCoordinates = Pick<RunnerCommandProject, 'deviceId' | 'repoId'>;
function commandQuery(scene: RunnerCommandScene, project?: CommandCoordinates) {
  return new URLSearchParams({ scene, ...(project && { deviceId: project.deviceId, repoId: project.repoId }) });
}
export const listRunnerQuickCommands = (scene: RunnerCommandScene, signal?: AbortSignal, project?: CommandCoordinates) =>
  request<{ commands: RunnerQuickCommand[]; projectCommands?: RunnerProjectCommand[]; projectStatus?: RunnerProjectCommandStatus }>(`/quick-commands?${commandQuery(scene, project)}`, {}, signal);
export const listManagedTools = (signal?: AbortSignal) => request<{ tools: ManagedTool[] }>('/managed-tools', {}, signal);
export const searchHandoffUsers = (query: string, signal?: AbortSignal) => request<{ users: HandoffUser[] }>(`/handoffs/users?q=${encodeURIComponent(query)}`, {}, signal);
export const previewRunnerHandoff = (taskId: string, signal?: AbortSignal) => request<HandoffPreview>(`/tasks/${encodeURIComponent(taskId)}/handoffs/preview`, { method: 'POST', body: '{}' }, signal);
export const summarizeRunnerHandoff = (taskId: string, kind: HandoffKind, signal?: AbortSignal) => request<{ summary: string }>(`/tasks/${encodeURIComponent(taskId)}/handoffs/summary`, { method: 'POST', body: JSON.stringify({ kind }) }, signal);
export const createRunnerHandoff = (taskId: string, input: { id: string; kind: HandoffKind; recipientId?: string; summary: string }, signal?: AbortSignal) => request<{ handoff: Handoff }>(`/tasks/${encodeURIComponent(taskId)}/handoffs`, { method: 'POST', body: JSON.stringify(input) }, signal);
export async function listRunnerHandoffs(signal?: AbortSignal) {
  const data = await request<{ handoffs: Handoff[] }>('/handoffs', {}, signal);
  if (!Array.isArray(data?.handoffs)) throw new Error('任务交接列表格式异常，请稍后重试。');
  return data;
}
export const retryRunnerHandoff = (id: string, signal?: AbortSignal) => request<{ handoff: Handoff }>(`/handoffs/${encodeURIComponent(id)}/retry`, { method: 'POST', body: '{}' }, signal);
export const cancelRunnerHandoff = (id: string, signal?: AbortSignal) => request<{ handoff: Handoff }>(`/handoffs/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: '{}' }, signal);
export const rejectRunnerHandoff = (id: string, signal?: AbortSignal) => request<{ handoff: Handoff }>(`/handoffs/${encodeURIComponent(id)}/reject`, { method: 'POST', body: '{}' }, signal);
export const acceptRunnerHandoff = (id: string, input: { deviceId: string; repoId: string; mode: 'edit' | 'plan'; prompt: string }, signal?: AbortSignal) => request<{ handoff: Handoff }>(`/handoffs/${encodeURIComponent(id)}/accept`, { method: 'POST', body: JSON.stringify(input) }, signal);
export interface RunnerTaskInput { deviceId: string; repoId: string; prompt: string; mode: RunnerMode; images?: string[]; toolIds?: string[]; managedToolIds?: string[]; }
export interface RunnerMessageInput { message: string; images?: string[]; queued?: boolean; }
export const createRunnerTask = (input: RunnerTaskInput, signal?: AbortSignal) => request<{ task: RunnerTask }>('/tasks', { method: 'POST', body: JSON.stringify(input) }, signal);
export const getRunnerTaskEvents = (taskId: string, afterSeq: number, signal?: AbortSignal) => request<{ task: RunnerTask; events: RunnerEvent[] }>(`/tasks/${encodeURIComponent(taskId)}?afterSeq=${encodeURIComponent(String(afterSeq))}`, {}, signal);
export const sendRunnerMessage = (taskId: string, input: RunnerMessageInput, signal?: AbortSignal) => request<{ task: RunnerTask }>(`/tasks/${encodeURIComponent(taskId)}/messages`, { method: 'POST', body: JSON.stringify(input) }, signal);
export const withdrawRunnerMessage = (taskId: string, messageId: string) => request<{ task: RunnerTask }>(`/tasks/${encodeURIComponent(taskId)}/messages/${encodeURIComponent(messageId)}`, { method: 'DELETE' });
export const stopRunnerTask = (taskId: string, signal?: AbortSignal) => request<{ task: RunnerTask }>(`/tasks/${encodeURIComponent(taskId)}/stop`, { method: 'POST', body: '{}' }, signal);
export const respondRunnerApproval = (taskId: string, requestId: string, allow: boolean, signal?: AbortSignal) => request<{ task: RunnerTask }>(`/tasks/${encodeURIComponent(taskId)}/approvals/${encodeURIComponent(requestId)}`, { method: 'POST', body: JSON.stringify({ allow }) }, signal);
export const createRunnerTool = (deviceId: string, tool: Omit<RunnerTool, 'id'>, signal?: AbortSignal) => request<{ tools: RunnerTool[] }>(`/devices/${encodeURIComponent(deviceId)}/tools`, { method: 'POST', body: JSON.stringify(tool) }, signal);
export const updateRunnerTool = (deviceId: string, tool: RunnerTool, signal?: AbortSignal) => request<{ tools: RunnerTool[] }>(`/devices/${encodeURIComponent(deviceId)}/tools/${encodeURIComponent(tool.id)}`, { method: 'PUT', body: JSON.stringify(tool) }, signal);
export const deleteRunnerTool = (deviceId: string, toolId: string, signal?: AbortSignal) => request<{ tools: RunnerTool[] }>(`/devices/${encodeURIComponent(deviceId)}/tools/${encodeURIComponent(toolId)}`, { method: 'DELETE' }, signal);
export const testRunnerTool = (deviceId: string, toolId: string, signal?: AbortSignal) => request<{ names: string[] }>(`/devices/${encodeURIComponent(deviceId)}/tools/${encodeURIComponent(toolId)}/test`, { method: 'POST', body: '{}' }, signal);

export function isMcpToolName(name: string) { return name.startsWith('mcp__runner__'); }
export function readableRunnerToolName(name: string) { return isMcpToolName(name) ? name.slice('mcp__runner__'.length).replaceAll('_', ' ') : name; }

export function runnerEventText(event: RunnerEvent): string {
  const payload = event.payload && typeof event.payload === 'object' ? event.payload as Record<string, unknown> : {};
  if (event.type === 'text') return stringValue(payload.text);
  if (event.type === 'tool') return `工具：${stringValue(payload.toolName)}${payload.input === undefined ? '' : ` ${safeJson(payload.input)}`}`;
  if (event.type === 'status') return `状态：${stringValue(payload.status)}`;
  if (event.type === 'approval') return `等待审批：${stringValue(payload.toolName)} ${safeJson(payload.input)}`;
  if (event.type === 'worktree') return `工作树：${stringValue(payload.path)}`;
  if (event.type === 'error') return `错误：${stringValue(payload.message)}`;
  if (event.type === 'result') return `结果：${safeJson(event.payload)}`;
  return safeJson(event.payload);
}

function stringValue(value: unknown) { return typeof value === 'string' ? value : ''; }
function safeJson(value: unknown) { try { return JSON.stringify(value); } catch { return '[无法显示的数据]'; } }
