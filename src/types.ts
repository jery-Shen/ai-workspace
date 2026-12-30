import type { RunnerMode, RunnerTaskStatus } from './services/runnerService';
import type { ImageDraft } from './services/imageAttachments';

export interface ChatDraft extends ImageDraft {
  text: string;
}

export type MessageRole = 'user' | 'assistant' | 'notice';

export interface RunnerProposalCard {
  kind: 'proposal';
  id: string;
  deviceName: string;
  repoName: string;
  prompt: string;
  mode: RunnerMode;
  tools: string[];
  model: string;
  expiresAt: number;
  state: 'pending' | 'cancelled' | 'superseded' | 'dispatching' | 'created' | 'failed';
  taskId?: string;
  status?: RunnerTaskStatus;
  error?: string;
}

export interface RunnerTaskCard {
  kind: 'task';
  taskId: string;
  status: RunnerTaskStatus;
}

export type RunnerCard = RunnerProposalCard | RunnerTaskCard;

export interface ChatMessage {
  id: string;
  role: MessageRole;
  content: string;
  /** Original files are local to the open chat. History only returns their count. */
  files?: File[];
  imageCount?: number;
  createdAt: number;
  pending?: boolean;
  streamingText?: boolean;
  steps?: ToolStep[];
  elapsedMs?: number;
  interrupted?: boolean;
  error?: boolean;
  runnerCard?: RunnerCard;
}

export interface ChatModel {
  id: string;
  name: string;
}

/** Public custom-model metadata returned by the workspace server. */
export interface CustomModel {
  id: string;
  name: string;
  model: string;
  baseUrl: string;
  authType: 'bearer' | 'x-api-key';
}

/** Credentials are accepted only by custom-model management endpoints. */
export interface CustomModelDraft extends CustomModel {
  apiKey: string;
}

export interface ChatStatus {
  available: boolean;
  model: string;
  authentication: 'gateway' | 'not_verified';
  /** Catalog-provided models only. */
  models?: ChatModel[];
  customModels?: CustomModel[];
  cached?: boolean;
  refreshing?: boolean;
  message?: string;
}

export interface ToolScenario {
  id: string;
  name: string;
  description?: string;
  missingCapabilities?: string[];
}

export interface ThreadResponse {
  threadId: string;
}

export type ThreadChannel = 'external';

export interface ThreadSummary {
  threadId: string;
  generating?: boolean;
  title: string;
  model: string;
  modelSelection?: string;
  toolScenario?: string;
  /** Set when another channel (e.g. the external service) owns the conversation; it is read-only here. */
  channel?: ThreadChannel;
  updatedAt: string | number;
  createdAt: string | number;
}

export interface ThreadDetail extends ThreadSummary {
  messages: ChatMessage[];
  active: boolean;
  activeRunId?: string;
}

export interface ModelPreferenceResponse {
  saved: boolean;
  message?: string;
}

export interface CustomModelsResponse {
  customModels: CustomModel[];
  model: string | null;
}

export interface ToolStep {
  step: number;
  label: string;
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  durationMs?: number;
}

export type StreamEvent =
  | { type: 'run'; runId: string }
  | ({ type: 'tool' } & ToolStep)
  | { type: 'delta'; content: string }
  | { type: 'done'; runnerCard?: RunnerCard }
  | { type: 'error'; message: string; contextPreserved?: boolean };
