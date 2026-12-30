import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, Check, ChevronRight, CircleStop, CircleX, LoaderCircle, Terminal } from 'lucide-react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { isMcpToolName, readableRunnerToolName, type ContextUsage, type RunnerEvent, type RunnerTaskStatus } from '../services/runnerService';
import { buildRunnerTranscript, type ToolRecord } from '../services/runnerTranscript';
import './RunnerTranscript.css';

interface Props {
  events: RunnerEvent[];
  prompt: string;
  earlierPrompts?: Record<number, string>;
  status: RunnerTaskStatus;
  error?: string;
  model?: string;
  imageCount?: number;
  usage?: ContextUsage;
}

const components: Components = {
  img: ({ alt }) => <span>{alt || '[图片]'}</span>,
  a: ({ href, children }) => href && /^https?:\/\//i.test(href)
    ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> : <span>{children}</span>,
  table: ({ children }) => <div className="runner-table" role="region" aria-label="回答表格" tabIndex={0}><table>{children}</table></div>,
};

const Answer = memo(function Answer({ text }: { text: string }) {
  return <div className="runner-answer">
    <span className="runner-dot" aria-hidden="true" />
    <div className="runner-markdown"><ReactMarkdown remarkPlugins={[remarkGfm]} components={components} skipHtml>{text}</ReactMarkdown></div>
  </div>;
});

function toolTarget(input: unknown) {
  if (!input || typeof input !== 'object') return '';
  const { file_path, pattern, path, command } = input as Record<string, unknown>;
  return [file_path, pattern, path, command].filter((field) => typeof field === 'string').join(', ');
}

function approvalLabel(tool: ToolRecord) {
  if (tool.autoApproved === undefined) return '审批请求';
  return tool.autoApproved ? '已自动批准' : '已自动拒绝';
}

function ToolLine({ tool }: { tool: ToolRecord }) {
  const { input, name, approval } = tool;
  const fields = input && typeof input === 'object' ? Object.entries(input) : [];
  return <details className="runner-tool">
    <summary>
      <span className="runner-dot" aria-hidden="true" />
      <span>{approval && <em>{approvalLabel(tool)} · </em>}<b>{isMcpToolName(name) ? readableRunnerToolName(name) : name}</b>{isMcpToolName(name) && <em> · MCP</em>}({toolTarget(input)})</span>
      <ChevronRight size={14} aria-hidden="true" />
    </summary>
    <div className="runner-arguments">
      {fields.length ? fields.map(([key, value]) => <div key={key}>
        <span>{key}: </span>{typeof value === 'string' ? value : JSON.stringify(value, null, 2)}
      </div>) : typeof input === 'string' ? input : '无参数'}
    </div>
  </details>;
}

function ToolGroup({ tools, live }: { tools: ToolRecord[]; live: boolean }) {
  const lines = tools.map((tool) => <ToolLine key={tool.seq} tool={tool} />);
  if (tools.length <= 3) return lines;
  const last = tools[tools.length - 1];
  const counts = new Map<string, number>();
  for (const tool of tools) {
    const label = tool.approval ? approvalLabel(tool) : tool.name;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return <details className="runner-tool-group">
    <summary>
      <span className="runner-dot" aria-hidden="true" />
      <span>{Array.from(counts, ([name, count]) => `${name} × ${count}`).join(' · ')}
        {live && <span className="runner-latest">└ {last.name}({toolTarget(last.input)})</span>}
      </span>
      <ChevronRight size={14} aria-hidden="true" />
    </summary>
    {lines}
  </details>;
}

const progress = { queued: '等待 Runner 接收任务…', running: '执行中…', waiting_approval: '等待审批', stopping: '等待 Runner 确认停止…' };
const results = { completed: '本轮已完成', cancelled: '本轮已取消', failed: '本轮失败' };

function tokens(value: number) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1000) return `${Number((value / 1000).toFixed(value < 10_000 ? 1 : 0))}K`;
  return String(value);
}

function ContextMeter({ used, limit }: ContextUsage) {
  const exact = `${used.toLocaleString()}${limit ? ` / ${limit.toLocaleString()}` : ''} tokens`;
  const fraction = limit ? Math.min(1, used / limit) : 0;
  const filled = Math.round(fraction * 10);
  return <div className="runner-context" title={`最近一次模型请求的上下文占用：${exact}，非累计消耗`}>
    上下文
    {limit ? <span role="meter" aria-label="上下文占用" aria-valuemin={0} aria-valuemax={limit} aria-valuenow={Math.min(used, limit)} aria-valuetext={exact}>
      <span className="runner-context-bar" aria-hidden="true">{'█'.repeat(filled)}{'░'.repeat(10 - filled)}</span>
      {' │ '}{Math.floor(fraction * 100)}% │ {tokens(used)}/{tokens(limit)}
    </span> : <span>{tokens(used)} tokens</span>}
  </div>;
}

export default memo(function RunnerTranscript({ events, status, error, model, prompt, earlierPrompts, imageCount, usage }: Props) {
  const turns = useMemo(() => buildRunnerTranscript(events, status, error), [events, status, error]);
  const viewport = useRef<HTMLDivElement>(null);
  const [atBottom, setAtBottom] = useState(true);
  const active = status !== 'completed' && status !== 'failed' && status !== 'cancelled';
  const following = useRef(active);
  const wasActive = useRef(active);

  function checkPosition() {
    const el = viewport.current!;
    following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
    setAtBottom(following.current);
  }

  useLayoutEffect(() => {
    const el = viewport.current!;
    el.addEventListener('toggle', checkPosition, true);
    window.addEventListener('resize', checkPosition);
    return () => {
      el.removeEventListener('toggle', checkPosition, true);
      window.removeEventListener('resize', checkPosition);
    };
  }, []);

  useLayoutEffect(() => {
    const el = viewport.current!;
    if (following.current || (active && !wasActive.current)) el.scrollTop = el.scrollHeight;
    wasActive.current = active;
    checkPosition();
  }, [turns, active]);

  return <section className="runner-transcript" aria-label="任务输出">
    <div className="runner-console-bar">
      <Terminal size={16} aria-hidden="true" /> 执行输出
      {model && <span title="本轮任务模型">{model}</span>}
      {!atBottom && <button type="button" onClick={() => {
        const el = viewport.current!;
        el.scrollTop = el.scrollHeight;
        checkPosition();
      }}><ArrowDown size={13} /> 到底部</button>}
    </div>
    <div className="runner-console-body" ref={viewport} tabIndex={0} onScroll={checkPosition}>
      {turns.map(({ afterSeq, blocks, result, prompt: savedPrompt, imageCount: savedCount }, index) => {
        const question = savedPrompt ?? (index === turns.length - 1 ? prompt : earlierPrompts?.[afterSeq]);
        const count = savedCount ?? (index === turns.length - 1 ? imageCount : undefined);
        const ResultIcon = result === 'completed' ? Check : result === 'failed' ? CircleX : CircleStop;
        return <div className="runner-turn" key={afterSeq}>
          {question ? <div className="runner-question"><span aria-hidden="true">❯</span>{question}{count ? <small className="runner-question-images">附图 {count} 张</small> : null}</div> : <div className="runner-turn-label">第 {index + 1} 轮</div>}
          {blocks.map((block, i) => {
            const key = `${block.kind}-${block.seq}`;
            if (block.kind === 'text') return <Answer key={key} text={block.text} />;
            if (block.kind === 'input') return block.messages.map((message, n) => <div className="runner-question" key={`${key}-${n}`}><span aria-hidden="true">❯</span>{message}</div>);
            if (block.kind === 'tools') return <ToolGroup key={key} tools={block.tools} live={!result && i === blocks.length - 1} />;
            return <div key={key} className="runner-failure" role="alert"><CircleX size={15} />{block.message}</div>;
          })}
          {result && <div className={`runner-outcome ${result}`}><ResultIcon size={14} />{results[result]}</div>}
        </div>;
      })}
      {active && <div className={`runner-outcome ${status}`} role="status"><LoaderCircle size={14} />{progress[status]}</div>}
    </div>
    {usage && <ContextMeter {...usage} />}
  </section>;
});
