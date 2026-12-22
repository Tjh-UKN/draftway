import {useDeferredValue, useId, useMemo, useRef, useState} from 'react';
import {ChevronLeft, ChevronRight, CircleAlert, CircleCheck, CircleDashed, CirclePause, Clock3, LoaderCircle, Search, X} from 'lucide-react';
import {Dialog} from './ui';
import {type WorkbenchState} from './core';
import {createHubSearch, filterBatches, hubBatches, hubFilters, hubSessions, inHubFilter, type HubFilter, type HubResult} from './agent-hub';
import {ParallelBatches, type SummarizeBatch} from './ParallelBatches';
import {transcriptSearchPattern} from './session-search';
import './agent-hub.css';

const pageSize = 10;
const filters = Object.keys(hubFilters) as HubFilter[];
const statusIcons = {input: CirclePause, error: CircleAlert, done: CircleCheck, running: LoaderCircle, idle: CircleDashed};
const clock = new Intl.DateTimeFormat('zh-CN', {hour: '2-digit', minute: '2-digit', hour12: false});
const calendar = new Intl.DateTimeFormat('zh-CN', {month: '2-digit', day: '2-digit'});
const keyOf = ({entry, hit}: HubResult) => JSON.stringify([entry.session.id, hit?.message.id]);

function highlight(text: string, query: string) {
  if (!query) return text;
  const match = transcriptSearchPattern(query).exec(text);
  if (!match) return text;
  return <>{text.slice(0, match.index)}<mark>{match[0]}</mark>{text.slice(match.index + match[0].length)}</>;
}

function HubRow({result, query}: {result: HubResult; query: string}) {
  const {entry, hit} = result;
  const {session, status, workspace, provider} = entry;
  const Icon = statusIcons[status];
  const date = new Date(hit?.message.at ?? entry.recent);
  const today = date.toDateString() === new Date().toDateString();
  const queued = session.queuedMessages?.length ?? 0;
  return <>
    <span className="hub-status" data-status={status}>
      <Icon size={15} aria-hidden="true" className={status === 'running' ? 'spinning' : undefined}/>{entry.label}
    </span>
    <span className="hub-main">
      <strong>{session.unread && <i aria-label="未读"/>}{highlight(session.title, query)}</strong>
      <span>{hit && (hit.message.role === 'user' ? '你 · ' : provider + ' · ')}
        {highlight((hit?.snippet ?? entry.preview.slice(0, 160)).replace(/\s+/g, ' '), query)}
      </span>
    </span>
    <span className="hub-context">
      <span>{highlight(workspace, query)}</span>
      <span>{highlight(provider, query)}{session.integrationId === 'demo-agent' && ' · 模拟'}</span>
    </span>
    <span className="hub-meta">
      <time title={date.toLocaleString('zh-CN')}>{today ? clock.format(date) : calendar.format(date)}</time>
      {queued > 0 && <span><Clock3 size={11}/>{session.queuePaused ? '暂停' : '排队'} {queued}</span>}
    </span>
  </>;
}

export function AgentHub({state, onOpen, onClose, onParallel, initialBatch, onTreeReview, onSummarize}: {
  onParallel?:()=>void;
  initialBatch?: string;
  onTreeReview?: (id: string) => void;
  onSummarize?: SummarizeBatch;
  state: WorkbenchState;
  onOpen: (id: string, messageId?: string) => void;
  onClose: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const list = useId();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<HubFilter>('all');
  const [workspace, setWorkspace] = useState('');
  const [selection, setSelection] = useState('');
  const [batchMode, setBatchMode] = useState(!!initialBatch);
  const [batchQuery, setBatchQuery] = useState('');
  const [batchId, setBatchId] = useState(initialBatch);
  const term = useDeferredValue(query.trim());
  const pending = term !== query.trim();
  const {spaces, sessions, runs} = state;
  const entries = useMemo(() => hubSessions({spaces, sessions, runs}), [spaces, sessions, runs]);
  const batches = useMemo(() => hubBatches(entries), [entries]);
  const showBatches = batchMode && !!batches.length;
  const matches = useMemo(() => filterBatches(batches, workspace, batchQuery), [batches, workspace, batchQuery]);
  const batchIndex = Math.max(0, matches.findIndex(b => b.id === batchId));
  const search = useMemo(() => createHubSearch(term), [term]);
  const results = useMemo(() => showBatches ? [] : search(entries, workspace), [entries, search, workspace, showBatches]);
  const counts = useMemo(() => filters.map(key => results.reduce((n, result) => n + Number(inHubFilter(result, key)), 0)), [results]);
  const visible = useMemo(() => results.filter(result => inHubFilter(result, filter)), [results, filter]);
  const current = selection ? Math.max(0, visible.findIndex(row => keyOf(row) === selection)) : 0;
  const start = Math.floor(current / pageSize) * pageSize;
  const selected = visible[current];
  function select(index: number) {
    const row = visible[Math.max(0, Math.min(index, visible.length - 1))];
    if (row) setSelection(keyOf(row));
    input.current?.focus();
  }
  function open(row: HubResult) {
    if (!pending) onOpen(row.entry.session.id, row.hit?.message.id);
  }
  function resetSelection() {setSelection('');input.current?.focus();}
  function switchView(batch: boolean) {
    setBatchMode(batch);
    input.current?.focus();
  }
  return <Dialog title="Agent 总览" className="agent-hub" onClose={onClose}>
    <div className="hub-tools">
      {!!batches.length && <div className="hub-views" role="group" aria-label="总览视图">
        <button type="button" aria-pressed={!showBatches} onClick={() => switchView(false)}>会话搜索</button>
        <button type="button" aria-pressed={showBatches} onClick={() => switchView(true)}>并行批次</button>
      </div>}
      {showBatches ? <div className="hub-search">
        <Search size={16} aria-hidden="true"/>
        <input ref={input} data-dialog-initial-focus aria-label="搜索并行批次" placeholder="搜索任务、工作区或执行器"
          value={batchQuery} onChange={event => setBatchQuery(event.target.value)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey) return;
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              const batch = matches[batchIndex + (event.key === 'ArrowDown' ? 1 : -1)];
              if (batch) setBatchId(batch.id);
            }
          }}/>
        {batchQuery && <button type="button" className="icon-button" aria-label="清空批次搜索" onClick={() => {
          setBatchQuery('');input.current?.focus();
        }}><X size={14}/></button>}
      </div> : <div className="hub-search">
        <Search size={16} aria-hidden="true"/>
        <input ref={input} data-dialog-initial-focus role="combobox" aria-expanded="true" aria-autocomplete="list"
          aria-label="跨工作区搜索" aria-controls={list} aria-activedescendant={selected ? list + '-' + current : undefined}
          placeholder="搜索会话、消息、文件名或工作区" autoComplete="off" value={query}
          onChange={event => {setQuery(event.target.value);setSelection('');}}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey) return;
            const step = {ArrowDown: 1, ArrowUp: -1, PageUp: -pageSize, PageDown: pageSize}[event.key];
            if (step) {event.preventDefault();select(current + step);}
            if (event.key === 'Enter' && selected) {event.preventDefault();if (!event.repeat) open(selected);}
          }}/>
        {query && <button type="button" className="icon-button" aria-label="清空搜索" onClick={() => {setQuery('');resetSelection();}}><X size={14}/></button>}
      </div>}
      <select aria-label="筛选工作区" value={workspace} onChange={event => {setWorkspace(event.target.value);resetSelection();}}>
        <option value="">全部工作区</option>
        {spaces.map(space => <option key={space.id} value={space.id}>{space.name}</option>)}
      </select>
    </div>
    {showBatches ? <ParallelBatches batches={matches} index={batchIndex} onSelect={setBatchId}
      onOpen={onOpen} onTreeReview={onTreeReview} onSummarize={onSummarize} onReset={() => {
        setBatchQuery('');setWorkspace('');input.current?.focus();
      }}/> : <>
    <div className="hub-filters" role="group" aria-label="筛选会话状态">
      {filters.map((key, index) => <button type="button" key={key} aria-pressed={key === filter}
        onClick={() => {setFilter(key);resetSelection();}}>{hubFilters[key]}<span>{counts[index]}</span></button>)}
    </div>
    <div id={list} role="listbox" className="hub-list" aria-label="Agent 会话" aria-busy={pending}>
      {visible.slice(start, start + pageSize).map((result, i) => <button type="button" key={keyOf(result)}
        id={list + '-' + (i + start)} role="option" aria-selected={i + start === current} tabIndex={-1}
        aria-posinset={i + start + 1} aria-setsize={visible.length} onClick={() => open(result)}>
        <HubRow result={result} query={term}/>
      </button>)}
      {!visible.length && <div className="hub-empty">{sessions.length
        ? <>没有符合条件的会话<button type="button" className="text-button" onClick={() => {
          setFilter('all');setWorkspace('');setQuery('');resetSelection();
        }}>清除筛选</button></>
        : '还没有会话。从工作区新建会话后，即可在这里跟踪进度。'}</div>}
    </div>
    </>}
    <div className="hub-foot">
      {onParallel&&<button className="outline-button" onClick={onParallel}>并行任务</button>}
      {showBatches ? <>
        <span>↑ ↓ 切换批次　Esc 关闭</span>
        <span role="status">{matches.length} 个批次</span>
      </> : <>
      <span>↑ ↓ 选择　Enter 打开　Esc 关闭</span>
      <span role="status">{pending ? '搜索中…' : visible.length + (term ? ' 条结果' : ' 个会话')}</span>
      {visible.length > pageSize && <>
        <button type="button" className="icon-button" aria-label="上一页" disabled={!start} onClick={() => select(start - pageSize)}><ChevronLeft size={15}/></button>
        <span>{1 + start / pageSize} / {Math.ceil(visible.length / pageSize)}</span>
        <button type="button" className="icon-button" aria-label="下一页" disabled={start + pageSize >= visible.length} onClick={() => select(start + pageSize)}><ChevronRight size={15}/></button>
      </>}
      </>}
    </div>
  </Dialog>;
}
