import type { RunnerEvent, RunnerTaskStatus } from './runnerService';

export interface ToolRecord {
  seq: number;
  name: string;
  input: unknown;
  approval: boolean;
  autoApproved?: boolean;
}

type Block =
  | { kind: 'text'; seq: number; text: string }
  | { kind: 'input'; seq: number; messages: string[] }
  | { kind: 'tools'; seq: number; tools: ToolRecord[] }
  | { kind: 'error'; seq: number; message: string };

interface Turn {
  afterSeq: number;
  blocks: Block[];
  prompt?: string;
  imageCount?: number;
  result?: 'completed' | 'failed' | 'cancelled';
}

export function buildRunnerTranscript(events: RunnerEvent[], status: RunnerTaskStatus, error?: string) {
  let turn: Turn = { afterSeq: 0, blocks: [] };
  const turns: Turn[] = [turn];
  const addError = (seq: number, message: string) => {
    if (!turn.blocks.some((block) => block.kind === 'error' && block.message === message)) {
      turn.blocks.push({ kind: 'error', seq, message });
    }
  };

  for (const { type, payload, seq } of events) {
    if (type === 'status' || type === 'worktree') continue;
    const data = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
    const last = turn.blocks.at(-1);
    if (type === 'text' && typeof data.text === 'string' && data.text) {
      if (last?.kind === 'text') last.text += data.text;
      else turn.blocks.push({ kind: 'text', seq, text: data.text });
    } else if (type === 'input' && Array.isArray(data.messages)) {
      turn.blocks.push({ kind: 'input', seq, messages: data.messages.filter(message => typeof message === 'string') });
    } else if (type === 'tool' || type === 'approval') {
      const tool: ToolRecord = { seq, name: typeof data.toolName === 'string' ? data.toolName : '工具', input: data.input, approval: type === 'approval' };
      if (tool.approval && typeof data.autoApproved === 'boolean') tool.autoApproved = data.autoApproved;
      if (last?.kind === 'tools') last.tools.push(tool);
      else turn.blocks.push({ kind: 'tools', seq, tools: [tool] });
    } else if (type === 'error') {
      addError(seq, typeof data.message === 'string' ? data.message : 'Runner 执行失败。');
    } else if (type === 'result') {
      if (typeof data.prompt === 'string') turn.prompt = data.prompt;
      if (typeof data.imageCount === 'number') turn.imageCount = data.imageCount;
      const summary = typeof data.summary === 'string' ? data.summary : '';
      if (data.status === 'completed' || data.status === 'failed' || data.status === 'cancelled') turn.result = data.status;
      if (typeof data.error === 'string' && data.error) addError(seq, data.error);
      if (summary.trim() && !turn.blocks.some((block) => block.kind === 'text' && block.text.trim())) {
        if (turn.result === 'failed') addError(seq, summary);
        else turn.blocks.push({ kind: 'text', seq, text: summary });
      }
      turn = { afterSeq: seq, blocks: [] };
      turns.push(turn);
    }
  }

  // A queued follow-up has no events yet. Only discard the empty tail for a finished task.
  if (status === 'completed' || status === 'failed' || status === 'cancelled') {
    if (turns.length > 1 && !turn.blocks.length) turns.pop();
    turn = turns[turns.length - 1];
    // The Hub can confirm a stop even if the Runner had just finished successfully.
    turn.result = status;
  }
  if (error) addError(events.at(-1)?.seq ?? 0, error);
  return turns;
}
