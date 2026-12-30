import type { ChatStatus, CustomModelDraft, CustomModelsResponse, ModelPreferenceResponse, RunnerCard, RunnerProposalCard, StreamEvent, ThreadDetail, ThreadResponse, ThreadSummary, ToolScenario } from '../types';
import { UnauthorizedError } from './authService';
import { attachments } from './imageAttachments';

const jsonHeaders = { 'Content-Type': 'application/json' };

export class ChatRequestError extends Error {
  constructor(message: string, readonly contextPreserved = false) {
    super(message);
  }
}

export class ThreadNotFoundError extends Error {
  constructor() {
    super('历史会话不存在或已过期');
  }
}

export class StreamDisconnectedError extends Error {
  constructor() {
    super('响应在完成前中断');
  }
}

export async function getChatStatus(signal?: AbortSignal, refresh = false): Promise<ChatStatus> {
  const response = await fetch(refresh ? '/api/chat/status?refresh=1' : '/api/chat/status', { signal });
  if (response.status === 401) throw new UnauthorizedError();
  const body = await response.json().catch(() => null) as (ChatStatus & { retryable?: boolean }) | null;
  if (!response.ok) {
    if (body?.retryable) throw new Error(body.message || '无法获取服务状态');
    if (body && body.available === false) return body;
    throw new Error('无法获取服务状态');
  }
  if (!body) throw new Error('服务返回了无效的状态');
  return body;
}

export async function getToolScenarios(signal?: AbortSignal): Promise<ToolScenario[]> {
  const response = await fetch('/api/chat/tools', { signal });
  if (response.status === 401) throw new UnauthorizedError();
  const body = await response.json().catch(() => null) as { scenarios?: unknown } | null;
  if (!response.ok || !Array.isArray(body?.scenarios) || !body.scenarios.every((item: unknown) =>
    item !== null && typeof item === 'object' && 'id' in item && typeof item.id === 'string'
    && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(item.id) && !['auto', 'none'].includes(item.id)
    && 'name' in item && typeof item.name === 'string' && item.name.length > 0
    && (!('description' in item) || typeof item.description === 'string')
    && (!('missingCapabilities' in item) || (Array.isArray(item.missingCapabilities) && item.missingCapabilities.every((name: unknown) => typeof name === 'string'))),
  )) throw new Error('无法获取工具场景，可选择不使用工具后继续。');
  return body.scenarios as ToolScenario[];
}

export async function savePreferredModel(model: string, signal?: AbortSignal): Promise<ModelPreferenceResponse> {
  const response = await fetch('/api/chat/preferences', {
    method: 'PUT',
    headers: jsonHeaders,
    body: JSON.stringify({ model }),
    signal,
  });
  if (response.status === 401) throw new UnauthorizedError();
  const body = await response.json().catch(() => null) as ModelPreferenceResponse | null;
  if (!response.ok) throw new Error(body?.message || '无法保存模型偏好');
  if (!body || typeof body.saved !== 'boolean') throw new Error('服务返回了无效的偏好保存结果');
  return body;
}

async function customModelsRequest(url: string, method: 'POST' | 'PUT' | 'DELETE', body?: unknown, signal?: AbortSignal): Promise<CustomModelsResponse> {
  const response = await fetch(url, { method, headers: body === undefined ? undefined : jsonHeaders, body: body === undefined ? undefined : JSON.stringify(body), signal });
  if (response.status === 401) throw new UnauthorizedError();
  const result = await response.json().catch(() => null) as (CustomModelsResponse & { error?: unknown }) | null;
  if (!response.ok) throw new Error(typeof result?.error === 'string' ? result.error : '自定义模型保存失败');
  if (!result || !Array.isArray(result.customModels) || (result.model !== null && typeof result.model !== 'string')) throw new Error('服务返回了无效的自定义模型结果');
  return result;
}

export function createCustomModel(model: CustomModelDraft, signal?: AbortSignal): Promise<CustomModelsResponse> {
  return customModelsRequest('/api/chat/custom-models', 'POST', model, signal);
}

export function updateCustomModel(id: string, model: CustomModelDraft, signal?: AbortSignal): Promise<CustomModelsResponse> {
  return customModelsRequest(`/api/chat/custom-models/${encodeURIComponent(id)}`, 'PUT', model, signal);
}

export function deleteCustomModel(id: string, signal?: AbortSignal): Promise<CustomModelsResponse> {
  return customModelsRequest(`/api/chat/custom-models/${encodeURIComponent(id)}`, 'DELETE', undefined, signal);
}

export async function createThread(signal?: AbortSignal): Promise<string> {
  const response = await fetch('/api/chat/threads', { method: 'POST', signal });
  if (response.status === 401) throw new UnauthorizedError();
  if (!response.ok) throw new Error('无法创建新对话');
  const body = (await response.json()) as ThreadResponse;
  if (!body.threadId || typeof body.threadId !== 'string') throw new Error('服务返回了无效的对话标识');
  return body.threadId;
}

export async function listThreads(signal?: AbortSignal): Promise<ThreadSummary[]> {
  const response = await fetch('/api/chat/threads', { signal });
  if (response.status === 401) throw new UnauthorizedError();
  const body = await response.json().catch(() => null) as { threads?: unknown } | null;
  if (!response.ok || !body || !Array.isArray(body.threads)) throw new Error('无法获取历史会话');
  return body.threads as ThreadSummary[];
}

export async function getThread(threadId: string, signal?: AbortSignal): Promise<ThreadDetail> {
  const response = await fetch(`/api/chat/threads/${encodeURIComponent(threadId)}`, { signal });
  if (response.status === 401) throw new UnauthorizedError();
  if (response.status === 404) throw new ThreadNotFoundError();
  const body = await response.json().catch(() => null) as ThreadDetail | null;
  if (!response.ok || !body || !Array.isArray(body.messages)) throw new Error('无法加载历史会话');
  const messages = body.messages.map((message) => {
    if (message.runnerCard === undefined) return message;
    const runnerCard = parseRunnerCard(message.runnerCard);
    if (!runnerCard) throw new Error('服务返回了无效的 Runner 任务建议');
    return { ...message, runnerCard };
  });
  return { ...body, messages };
}

export async function deleteThread(threadId: string): Promise<void> {
  const response = await fetch(`/api/chat/threads/${encodeURIComponent(threadId)}`, { method: 'DELETE' });
  if (response.status === 401) throw new UnauthorizedError();
  if (response.status === 409) throw new Error('该会话正在生成回答，请结束后再删除。');
  if (!response.ok && response.status !== 404) throw new Error('删除会话失败，请稍后重试。');
}

export async function updateRunnerProposal(threadId: string, proposalId: string, action: 'confirm' | 'cancel', signal?: AbortSignal): Promise<RunnerCard> {
  const response = await fetch(`/api/chat/threads/${encodeURIComponent(threadId)}/runner-proposals/${encodeURIComponent(proposalId)}/${action}`, {
    method: 'POST', headers: jsonHeaders, body: '{}', signal,
  });
  if (response.status === 401) throw new UnauthorizedError();
  const body = await response.json().catch(() => null) as { runnerCard?: unknown; error?: unknown } | null;
  if (!response.ok) throw new Error(typeof body?.error === 'string' ? body.error : '更新 Runner 任务建议失败');
  const runnerCard = parseRunnerCard(body?.runnerCard);
  if (!runnerCard || runnerCard.kind !== 'proposal' || runnerCard.id !== proposalId) throw new Error('服务返回了无效的 Runner 任务建议');
  return runnerCard;
}

const runnerModes = new Set(['plan', 'edit', 'autoEdit']);
const runnerStatuses = new Set(['queued', 'running', 'waiting_approval', 'stopping', 'completed', 'failed', 'cancelled']);
const proposalStates = new Set(['pending', 'cancelled', 'superseded', 'dispatching', 'created', 'failed']);

function parseRunnerCard(value: unknown): RunnerCard | null {
  if (!value || typeof value !== 'object') return null;
  const card = value as Record<string, unknown>;
  const validStatus = typeof card.status === 'string' && runnerStatuses.has(card.status);
  if (card.kind === 'task' && typeof card.taskId === 'string' && card.taskId && validStatus) {
    return { kind: 'task', taskId: card.taskId, status: card.status as import('./runnerService').RunnerTaskStatus };
  }
  if (card.kind !== 'proposal'
    || typeof card.id !== 'string' || !card.id
    || typeof card.deviceName !== 'string' || typeof card.repoName !== 'string' || typeof card.prompt !== 'string'
    || typeof card.model !== 'string' || !Number.isSafeInteger(card.expiresAt)
    || typeof card.mode !== 'string' || !runnerModes.has(card.mode)
    || typeof card.state !== 'string' || !proposalStates.has(card.state)
    || !Array.isArray(card.tools) || !card.tools.every((tool) => typeof tool === 'string')
    || (card.taskId !== undefined && (typeof card.taskId !== 'string' || !card.taskId))
    || (card.status !== undefined && !validStatus)
    || (card.state === 'created' && (!validStatus || !card.taskId))
    || (card.state === 'dispatching' && !card.taskId)
    || (card.error !== undefined && typeof card.error !== 'string')) return null;
  return {
    kind: 'proposal', id: card.id, deviceName: card.deviceName, repoName: card.repoName, prompt: card.prompt,
    mode: card.mode as RunnerProposalCard['mode'], tools: card.tools as string[], model: card.model, expiresAt: card.expiresAt as number,
    state: card.state as RunnerProposalCard['state'], ...(card.taskId === undefined ? {} : { taskId: card.taskId }),
    ...(card.status === undefined ? {} : { status: card.status as RunnerProposalCard['status'] }),
    ...(card.error === undefined ? {} : { error: card.error }),
  };
}

function dispatchEvent(raw: string, onEvent: (event: StreamEvent) => void): void {
  const dataLines = raw
    .replace(/\r/g, '')
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trimStart());

  if (!dataLines.length) return;
  const data = dataLines.join('\n');
  if (!data || data === '[DONE]') return;

  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw new Error('服务返回了无法解析的流事件');
  }
  if (!parsed || typeof parsed !== 'object' || !('type' in parsed) || typeof parsed.type !== 'string') {
    throw new Error('服务返回了无效的流事件');
  }
  const event = parsed as Record<string, unknown>;
  if (event.type === 'delta' && typeof event.content === 'string') {
    onEvent({ type: 'delta', content: event.content });
  } else if (event.type === 'tool' && typeof event.label === 'string' && event.label
    && (event.status === 'running' || event.status === 'completed' || event.status === 'failed')
    && typeof event.step === 'number' && Number.isSafeInteger(event.step) && event.step > 0
    && (event.durationMs === undefined || (typeof event.durationMs === 'number' && Number.isSafeInteger(event.durationMs) && event.durationMs >= 0))) {
    onEvent({ type: 'tool', label: event.label, status: event.status, step: event.step, durationMs: event.durationMs });
  } else if (event.type === 'done') {
    const runnerCard = event.runnerCard === undefined ? undefined : parseRunnerCard(event.runnerCard);
    if (event.runnerCard !== undefined && !runnerCard) throw new Error('服务返回了无效的流事件');
    onEvent({ type: 'done', ...(runnerCard ? { runnerCard } : {}) });
  } else if (event.type === 'error' && typeof event.message === 'string') {
    onEvent({ type: 'error', message: event.message, contextPreserved: event.contextPreserved === true });
  } else {
    throw new Error('服务返回了无效的流事件');
  }
}

function runUrl(threadId: string, runId: string) {
  return `/api/chat/threads/${encodeURIComponent(threadId)}/runs/${encodeURIComponent(runId)}`;
}

export async function stopGeneration(threadId: string, runId: string) {
  const response = await fetch(runUrl(threadId, runId) + '/stop', { method: 'POST', keepalive: true });
  if (response.status === 401) throw new UnauthorizedError();
  if (!response.ok) throw new Error('未能停止生成，请重试。');
}

/** A fresh subscription replays this turn from the beginning. Never resend the question. */
export async function followGeneration(threadId: string, runId: string, onEvent: (event: StreamEvent) => void, signal: AbortSignal) {
  const response = await fetch(runUrl(threadId, runId) + '/stream', {
    headers: { 'X-Tool-Progress': '1' }, signal,
  });
  if (response.status === 401) throw new UnauthorizedError();
  if (response.status === 204) return;
  if (!response.ok) throw new StreamDisconnectedError();
  await readStream(response, onEvent, signal);
}

export async function streamMessage(
  threadId: string,
  message: string,
  onEvent: (event: StreamEvent) => void,
  signal?: AbortSignal,
  model?: string,
  toolScenario = 'auto',
  files?: File[],
): Promise<void> {
  const url = `/api/chat/threads/${encodeURIComponent(threadId)}/messages/stream`;
  const images = files?.length ? await attachments({ files }).catch((error) => {
    throw new ChatRequestError(error.message, true);
  }) : {};
  signal?.throwIfAborted();
  const options = {
    method: 'POST', headers: { ...jsonHeaders, 'X-Tool-Progress': '1' },
    body: JSON.stringify({ message, model, ...images, ...(toolScenario === 'auto' ? {} : { toolScenario }) }),
  };
  let response: Response;
  // A stopped SDK query may still be closing; only retry a rejected generation lock.
  for (let attempt = 0; ; attempt++) {
    response = await fetch(url, options).catch(() => { throw new StreamDisconnectedError(); });
    if (response.status === 401) throw new UnauthorizedError();
    if (response.ok) break;
    const body = await response.json().catch(() => null) as { error?: unknown; code?: unknown; contextPreserved?: boolean } | null;
    if (response.status === 413 && files?.length) {
      throw new ChatRequestError('图片请求过大，请缩小图片，或检查后端和反向代理的请求大小限制。', true);
    }
    if (response.status === 409 && body?.code === 'THREAD_MODEL_MISMATCH') {
      throw new ChatRequestError('消息未发送。当前后端版本不支持在同一会话切换模型，请更新并重启后端，或切回原模型继续。', true);
    }
    const busy = response.status === 409 && body?.code === 'THREAD_BUSY';
    if (!busy || attempt >= 4) {
      throw new ChatRequestError(typeof body?.error === 'string' ? body.error : '发送消息失败', busy || body?.contextPreserved === true);
    }
    await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
    signal?.throwIfAborted();
  }
  // Wait for the server-issued ID even if Stop was clicked during model setup.
  const runId = response.headers.get('X-Chat-Run-Id');
  if (signal?.aborted) {
    await response.body?.cancel().catch(() => undefined);
    if (runId && signal.reason === 'stop') await stopGeneration(threadId, runId);
    signal.throwIfAborted();
  }
  if (runId) onEvent({ type: 'run', runId });
  await readStream(response, onEvent, signal);
}

async function readStream(response: Response, onEvent: (event: StreamEvent) => void, signal?: AbortSignal) {
  if (!response.body) throw new StreamDisconnectedError();

  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal?.addEventListener('abort', cancel, { once: true });
  const decoder = new TextDecoder();
  let buffer = '';
  let done = false;

  try {
    while (true) {
      const { value, done: streamDone } = await reader.read().catch(() => { throw new StreamDisconnectedError(); });
      signal?.throwIfAborted();
      if (streamDone) break;
      buffer += decoder.decode(value, { stream: true });
      // Keep raw delimiters until a complete boundary arrives, including split CRLF.
      let boundary = /\r?\n\r?\n/.exec(buffer);
      while (boundary) {
        const event = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        dispatchEvent(event, (parsed) => {
          if (parsed.type === 'done') done = true;
          if (parsed.type === 'error') throw new ChatRequestError(parsed.message, parsed.contextPreserved);
          onEvent(parsed);
        });
        if (done) return;
        boundary = /\r?\n\r?\n/.exec(buffer);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      dispatchEvent(buffer, (parsed) => {
        if (parsed.type === 'done') done = true;
        if (parsed.type === 'error') throw new ChatRequestError(parsed.message, parsed.contextPreserved);
        onEvent(parsed);
      });
    }
    if (!done) throw new StreamDisconnectedError();
  } finally {
    signal?.removeEventListener('abort', cancel);
    await reader.cancel().catch(() => undefined);
  }
}
