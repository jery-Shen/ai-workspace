import { AlertCircle, ImageIcon, UserRound } from 'lucide-react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { ChatMessage } from '../types';
import ChatProgress from './ChatProgress';
import ChatImages from './ChatImages';
import RunnerTaskCard from './RunnerTaskCard';

interface ChatMessageItemProps {
  message: ChatMessage;
  runnerProposalReadOnly?: boolean;
  onRunnerProposalAction?: (id: string, action: 'confirm' | 'cancel') => Promise<void>;
  onOpenRunnerTask?: (taskId: string) => void;
}

const markdownComponents: Components = {
  table: ({ children }) => (
    <div className="markdown-table" role="region" aria-label="回答中的表格，可横向滚动" tabIndex={0}>
      <table>{children}</table>
    </div>
  ),
};

export default function ChatMessageItem({ message, runnerProposalReadOnly = false, onRunnerProposalAction, onOpenRunnerTask }: ChatMessageItemProps) {
  if (message.role === 'notice') {
    return <div className="reset-notice" role="status"><AlertCircle size={15} />{message.content}</div>;
  }

  const assistant = message.role === 'assistant';
  return (
    <article className={`message ${assistant ? 'assistant-message' : 'user-message'} ${message.error ? 'is-error' : ''}`}>
      <div className="avatar" aria-hidden="true">{!assistant && <UserRound size={16} />}</div>
      <div className="message-body">
        <div className="message-label">{assistant ? 'AI 助手' : '你'}</div>
        {assistant && (message.steps?.length || (message.pending && !message.content)) ? <ChatProgress message={message} /> : null}
        {assistant ? (
          <div className="markdown">{message.content && <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents} skipHtml>{message.content}</ReactMarkdown>}</div>
        ) : <>
          {message.files?.length ? <ChatImages files={message.files} /> : message.imageCount
            ? <span className="chat-image-count"><ImageIcon size={15} />{message.imageCount} 张图片</span> : null}
          {message.content && <p>{message.content}</p>}
        </>}
        {assistant && message.runnerCard && <RunnerTaskCard card={message.runnerCard} proposalReadOnly={runnerProposalReadOnly} onProposalAction={onRunnerProposalAction} onOpenTask={onOpenRunnerTask} />}
        {message.pending && message.content && !message.steps?.length && <span className="typing-cursor" aria-label="正在生成" />}
      </div>
    </article>
  );
}
