import {useEffect, useRef, useState} from 'react';
import {ChevronRight, CircleAlert, GitBranch, LoaderCircle, RefreshCw} from 'lucide-react';
import {batchFiles, canSummarizeBatch, type HubBatch} from './agent-hub';
import {batchChanges} from './worktrees';
import type {AgentSession} from './core';
import {agentNames} from './integrations';
import {useAgentRuntime} from './NativeAgents';
import './parallel-batches.css';

type Backend = NonNullable<AgentSession['agentId']>;
export type SummarizeBatch = (batch: HubBatch, backend: Backend) => void;

type Props = {
  batches: HubBatch[];
  index: number;
  onSelect: (id: string) => void;
  onOpen: (id: string) => void;
  onTreeReview?: (id: string) => void;
  onSummarize?: SummarizeBatch;
  onReset: () => void;
};

const time = new Intl.DateTimeFormat('zh-CN', {month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false});

function Progress({batch}: {batch: HubBatch}) {
  const counts = {done: 0, input: 0, error: 0, running: 0, idle: 0};
  batch.members.forEach(member => counts[member.status]++);
  return <span className="batch-progress">
    <span>完成 {counts.done}/{batch.members.length}</span>
    {!!counts.running && <span data-status="running">运行 {counts.running}</span>}
    {!!counts.input && <span data-status="input">待处理 {counts.input}</span>}
    {!!counts.error && <span data-status="error">异常 {counts.error}</span>}
  </span>;
}

function SummaryAction({batch, onSummarize}: {batch: HubBatch; onSummarize: SummarizeBatch}) {
  const runtime = useAgentRuntime();
  const [choice, setChoice] = useState<Backend>();
  if (!canSummarizeBatch(batch)) {
    return <div className="batch-summary-action" role="status">
      <span>可打开下方会话检查分工。收到文字回复后即可汇总。</span>
    </div>;
  }
  const available = (Object.keys(agentNames) as Backend[]).filter(id =>
    !runtime || runtime.backends.some(backend => backend.id === id && backend.available));
  const backend = choice && available.includes(choice) ? choice :
    batch.members.map(member => member.session.agentId).find(id => id && available.includes(id)) ?? available[0];
  const disabled = !backend || !!runtime?.readOnly;
  return <div className="batch-summary-action">
    <span>{runtime?.readOnly ? '当前工作区只读' : !backend ? '无可用执行器' : '新会话 · 不自动发送'}</span>
    <select aria-label="汇总执行器" disabled={disabled} value={backend ?? ''}
      onChange={event => setChoice(event.target.value as Backend)}>
      {!backend && <option value="">不可用</option>}
      {available.map(id => <option value={id} key={id}>{agentNames[id]}</option>)}
    </select>
    <button type="button" className="outline-button" aria-label="汇总到草稿" disabled={disabled}
      title="仅引用每个会话的任务和最近回复，生成可编辑的新会话草稿"
      onClick={() => {if (!disabled) onSummarize(batch, backend);}}>汇总到草稿</button>
  </div>;
}

function BatchDetails({batch, onOpen, onTreeReview, onSummarize}: Pick<Props, 'onOpen' | 'onTreeReview' | 'onSummarize'> & {batch: HubBatch}) {
  const [scan, setScan] = useState<{files: ReturnType<typeof batchFiles>; revision: string; at: number}>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const {members} = batch;
  const tree = members[0].session.worktree;
  const activeTrees = members.some(({session}) => session.worktree && !session.worktree.removed);
  const revision = JSON.stringify(members.map(({session, status}) =>
    [session.id, session.nativeRevision, session.worktree?.removed, status]));
  const stale = scan && scan.revision !== revision;
  const files = scan?.files;
  const byId = new Map(members.map(({session}) => [session.id, session]));
  async function inspect() {
    if (busy || !activeTrees) return;
    setBusy(true);
    setFailure('');
    setScan(undefined);
    try {
      const changes = await batchChanges(batch.id);
      setScan({files: batchFiles(batch, changes), revision, at: Date.now()});
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }
  return <section className="batch-detail" aria-label="批次详情">
    <div className="batch-heading">
      <div><strong title={batch.title}>{batch.title}</strong>
        <span title={tree?.root ?? members[0].session.cwd}>{batch.workspace} · {tree
          ? activeTrees ? '独立工作树 · ' + tree.base.slice(0, 8) : '工作树均已移除'
          : '共享工作目录'}</span>
      </div>
      {activeTrees && <button type="button" className="outline-button" disabled={busy} onClick={inspect}>
        {busy ? <LoaderCircle className="spinning" size={13}/> : <RefreshCw size={13}/>}
        {busy ? '检查中…' : '检查改动'}
      </button>}
    </div>
    {onSummarize && <SummaryAction batch={batch} onSummarize={onSummarize}/>}
    {failure && <p className="batch-error" role="alert">检查改动失败。{failure}</p>}
    {scan && files && <div className="batch-files">
      <span role="status">{time.format(scan.at)} 检查 · {files.total} 个文件
        {files.errors.size > 0 && <span> · {files.errors.size} 个工作树检查失败，结果不完整</span>}
        {stale && <span> · 会话有更新，请重新检查</span>}
      </span>
      {files.overlaps.length ? <details>
        <summary>{files.overlaps.length} 个重叠文件</summary>
        <ul>{files.overlaps.map(({path, owners}) => <li key={path}>
          <code title={path}>{path}</code>
          <span>{owners.map(id => byId.get(id)?.title).join('、')}</span>
        </li>)}</ul>
      </details> : !files.errors.size && <span> · 无路径重叠</span>}
    </div>}
    <ul className="batch-members">
      {members.map(({session, preview, status, label, provider}) => {
        const {id, title, worktree, queuedMessages, draft, messages} = session;
        const error = files?.errors.get(id);
        const count = files?.counts.get(id);
        const latest = !messages.length && (status === 'idle' || label === '队列暂停') ? queuedMessages?.[0]?.text || draft || preview : preview;
        return <li key={id}>
          <div className="batch-member">
            <button type="button" className="batch-jump" aria-label={'打开会话 ' + title} onClick={() => onOpen(id)}>
              <span className="batch-state" data-status={status}>
                <span>{worktree?.removed ? '已归档' : label}</span>
                <span>{provider}{session.integrationId === 'demo-agent' && ' · 模拟'}</span>
              </span>
              <span className="hub-main">
                <strong title={title}>{session.unread && <i aria-label="未读"/>}{title}</strong>
                <span title={latest.slice(0, 280)}>{latest.slice(0, 180).replace(/\s+/g, ' ')}</span>
              </span>
              <ChevronRight size={14} aria-hidden="true"/>
            </button>
            {worktree && !worktree.removed && onTreeReview &&
              <button type="button" className="batch-review" aria-label={'审查 ' + title}
                title={worktree.branch} onClick={() => onTreeReview(id)}>
                <GitBranch size={13}/>{count === undefined ? '审查' : count + ' 文件'}
              </button>}
          </div>
          {error && <p className="batch-error"><CircleAlert size={13}/>{error}</p>}
        </li>;
      })}
    </ul>
  </section>;
}

export function ParallelBatches({batches, index, onSelect, onOpen, onTreeReview, onSummarize, onReset}: Props) {
  const active = batches[index];
  const selected = useRef<HTMLButtonElement>(null);
  useEffect(() => {selected.current?.scrollIntoView({block: 'nearest'});}, [active?.id, index]);
  if (!active) return <div className="hub-empty">没有符合条件的批次
    <button type="button" className="text-button" onClick={onReset}>清除筛选</button></div>;
  return <div className="parallel-batches">
    <nav aria-label="并行批次列表" onKeyDown={event => {
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
      event.preventDefault();
      const buttons = Array.from(event.currentTarget.querySelectorAll('button'));
      const next = buttons[buttons.indexOf(event.target as HTMLButtonElement) + (event.key === 'ArrowUp' ? -1 : 1)];
      if (next) {next.focus();next.click();}
    }}>
      {batches.map(batch => <button key={batch.id} type="button" aria-pressed={active === batch}
        ref={active === batch ? selected : null} onClick={() => onSelect(batch.id)}>
        <span className="batch-caption"><span title={batch.workspace}>{batch.workspace}</span><time>{time.format(batch.createdAt)}</time></span>
        <strong title={batch.title}>{batch.title}</strong>
        <Progress batch={batch}/>
      </button>)}
    </nav>
    <BatchDetails key={active.id} batch={active} onOpen={onOpen} onTreeReview={onTreeReview} onSummarize={onSummarize}/>
  </div>;
}
