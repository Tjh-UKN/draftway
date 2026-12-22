import {memo, useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore} from 'react';
import {ChevronRight, ChevronUp, Ellipsis, FileText, Globe, ListChecks, LoaderCircle, ShieldCheck, Terminal, Wrench} from 'lucide-react';
import type {AgentSession, Run} from './core';
import type {SessionTranscripts, TranscriptActivity} from './session-transcript';
import {HighlightedCode} from '../HighlightedCode';
import CopyButton from '../CopyButton';
import './run-activity.css';

type Activity = NonNullable<Run['activity']>[number];

const phaseLabels: Record<NonNullable<Run['phase']>, string> = {
  sending: '正在发送…',
  connecting: '正在连接执行器…',
  submitting: '正在提交消息…',
  executing: '执行器处理中…',
  responding: '正在回复…',
};

const activityLabels: Record<Activity['status'], string> = {
  running: '运行中',
  completed: '已完成',
  failed: '失败',
  cancelled: '已停止',
};

const activityIcons = {command: Terminal, files: FileText, search: Globe, tool: Wrench, thinking: Ellipsis, plan: ListChecks, request: ShieldCheck};

function lastLine(text?: string) {
  const value = text?.trim();
  return value?.slice(value.lastIndexOf('\n') + 1);
}

const ActivityRow = memo(function ActivityRow({item, live, waiting}: {item: Activity; live: boolean; waiting: boolean}) {
  // Avoid running the syntax highlighter for every command in a collapsed history.
  const [showCode, setShowCode] = useState(false);
  const thinking = item.kind === 'thinking';
  const running = item.status === 'running';
  const label = running && waiting ? '等待你的操作' : running && !live ? '状态未确认' : activityLabels[item.status];
  const detail = thinking ? undefined : item.detail;
  const subject = thinking || item.kind === 'request' ? undefined : item.subject || detail?.split('\n')[0];
  const output = thinking ? undefined : item.output;
  const exitCode = thinking ? undefined : item.exitCode;
  const Icon = running && live && !waiting ? LoaderCircle : activityIcons[item.kind];
  const expandable = !!detail || !!output || exitCode !== undefined;
  const line = <>
    <Icon className={Icon === LoaderCircle ? 'spinning' : undefined} size={14} aria-hidden="true"/>
    <span className="activity-title">{thinking ? '思考' : item.title}</span>
    {subject && item.kind !== 'plan' && <span className="activity-target" title={subject}>{subject}</span>}
    {item.kind!=='request'&&<small data-status={item.status}>{label}</small>}
  </>;
  const latest = live && running && !waiting && lastLine(output);
  return <li className="run-activity-row" data-result={item.status}>
    {expandable ? <details className="activity-detail" open={item.kind === 'plan' && running && live ? true : undefined}
      onToggle={item.kind==='command' ? event=>setShowCode(event.currentTarget.open) : undefined}>
      <summary className="run-activity-line">{line}<ChevronRight size={13} className="activity-chevron" aria-hidden="true"/></summary>
      {detail && <>
        <span className="activity-output-label">{item.kind==='command'?'命令':'详情'}<CopyButton text={detail} label="复制步骤详情"/></span>
        <pre>{item.kind==='command' && showCode?<HighlightedCode source={detail} language={/\b(?:powershell|pwsh)(?:\.exe)?\b/i.test(detail)?'powershell':'bash'}/>:detail}</pre>
      </>}
      {output && <><span className="activity-output-label">输出摘录<CopyButton text={output} label="复制输出摘录"/></span><pre>{output}</pre></>}
      {exitCode !== undefined && <span className="activity-output-label">退出码 {exitCode}</span>}
    </details> : <div className="run-activity-line">{line}</div>}
    {latest && <code className="activity-live-output">{latest}</code>}
  </li>;
});

function collapsible(item:Activity) {
  return item.status === 'completed' && item.kind !== 'plan' && item.kind !== 'request';
}

export function TranscriptActivities({entries}: {entries: readonly TranscriptActivity[]}) {
  const groups: TranscriptActivity[][] = [];
  for (const entry of entries) {
    const group = groups.at(-1);
    const preceding = group?.[0];
    const completed = !!preceding && collapsible(entry.item) && collapsible(preceding.item);
    // Never hide failed or pending actions inside a group of successful operations.
    if (group && preceding?.runId === entry.runId && completed) group.push(entry);
    else groups.push([entry]);
  }
  const row = ({item, runId, live, waiting}: TranscriptActivity) =>
    <ActivityRow key={`${runId}-${item.kind}-${item.id}`} item={item} live={live} waiting={waiting}/>;
  return <ul className="run-activity-list transcript-activities" aria-label="执行步骤">
    {groups.map(group => {
      if(group.length===1)return row(group[0]);
      const search=group.every(entry=>entry.item.kind==='search');
      const sameAction=group.every(entry=>entry.item.title===group[0].item.title && entry.item.kind===group[0].item.kind);
      const Icon=sameAction?activityIcons[group[0].item.kind]:search?Globe:ListChecks;
      return <li key={`group-${group[0].runId}-${group[0].item.id}`} className="activity-search-group">
        <details>
          <summary><Icon size={14} aria-hidden="true"/><span>{search?'网页活动':sameAction?group[0].item.title:'执行步骤'} {group.length} 项</span><ChevronRight size={13} className="activity-chevron" aria-hidden="true"/></summary>
          <ul className="run-activity-list">{group.map(row)}</ul>
        </details>
      </li>;
    })}
  </ul>;
}

export function RunActivity({run}: {run: Run}) {
  const activeStep = run.activity?.some(item => item.status === 'running');
  const status = run.stopping ? '正在停止…' :
    run.state === 'running' && !activeStep ? (run.phase ? phaseLabels[run.phase] : '执行器处理中…') : null;

  if (!status) return null;
  return <section className="run-activity" aria-label="本轮执行进度">
    <div className="run-progress" role="status"><LoaderCircle size={15} className="spinning" aria-hidden="true"/><span>{status}</span></div>
  </section>;
}

const RunClock = memo(function RunClock({startedAt}: {startedAt: number}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    let timer: number | undefined;
    const check = () => {
      window.clearInterval(timer);
      if (!document.hidden) {
        setNow(Date.now());
        timer = window.setInterval(() => setNow(Date.now()), 1000);
      }
    };
    check();
    document.addEventListener('visibilitychange', check);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', check);
    };
  }, [startedAt]);
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  const pad = (n: number) => String(n).padStart(2, '0');
  return <time dateTime={`PT${seconds}S`} title="本轮用时，包含等待时间">
    {seconds >= 3600 && `${Math.floor(seconds / 3600)}:`}{pad(Math.floor(seconds / 60) % 60)}:{pad(seconds % 60)}
  </time>;
});

type LiveProps = {run: Run; session: AgentSession; store?: SessionTranscripts};

export function LiveRunBar({run, session, store}: LiveProps) {
  if (run.sessionId !== session.id || (run.state !== 'running' && run.state !== 'needs_input')) return null;
  return <CurrentRun key={run.id} run={run} session={session} store={store}/>;
}

function CurrentRun({run, session, store}: LiveProps) {
  const [open, setOpen] = useState(false);
  const host = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useId();
  const subscribe = useCallback((listener: () => void) =>
    store?.subscribe(session.id, listener) ?? (() => {}), [store, session.id]);
  // Reply tokens alone don't update the bar. Only consume current-turn tool frames.
  const snapshot = useCallback(() => {
    const frame = store?.get(session.id);
    return frame && frame.revision > (session.nativeRevision ?? 0) && frame.activity?.runId === run.id
      ? frame.activity : undefined;
  }, [store, session.id, session.nativeRevision, run.id]);
  const progress = useSyncExternalStore(subscribe, snapshot, snapshot);
  const {steps, current, failed} = useMemo(() => {
    // Keep native order, even when a plan or tool updates an older message.
    const updates = new Map(progress?.items.map(item => [item.id, item]));
    const items = (run.activity ?? []).map(item =>
      item.status === 'running' ? updates.get(item.id) ?? item : item).reverse();
    const steps = items.filter(item => item.kind !== 'thinking');
    const current = steps.find(item => item.status === 'running' && item.kind !== 'plan')
      ?? items.find(item => item.status === 'running');
    return {steps, current, failed: steps.filter(item => item.status === 'failed').length};
  }, [run.activity, progress]);
  const waiting = run.state === 'needs_input';
  const label = run.stopping ? '正在停止…' : waiting ? '等待你的操作' : current?.kind === 'thinking' ? '思考中' :
    current?.title || (run.phase ? phaseLabels[run.phase] : session.integrationId === 'demo-agent' ? '模拟执行中' : '执行器处理中…');
  const detail = !run.stopping && !waiting && current && current.kind !== 'thinking' && current.kind !== 'request'
    ? lastLine(current.output) || current.subject || current.detail?.split('\n', 1)[0] : undefined;
  const count = steps.length;
  const Icon = waiting && !run.stopping ? ShieldCheck : LoaderCircle;
  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: Event) => {
      if (event.target instanceof Node && !host.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', closeOutside, true);
    document.addEventListener('focusin', closeOutside, true);
    return () => {
      document.removeEventListener('pointerdown', closeOutside, true);
      document.removeEventListener('focusin', closeOutside, true);
    };
  }, [open]);
  return <div className="live-run" ref={host} data-waiting={waiting && !run.stopping || undefined}
    onKeyDown={event => {
      if (event.key === 'Escape' && open) {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        trigger.current?.focus({preventScroll:true});
      }
    }}>
    <button type="button" ref={trigger} className="live-run-summary" disabled={!count}
      aria-expanded={count ? open : undefined} aria-controls={count && open ? panel : undefined}
      onClick={() => setOpen(value => !value)}>
      <Icon size={14} className={Icon === LoaderCircle ? 'spinning' : undefined} aria-hidden="true"/>
      <span role="status">{label}</span>
      {detail && <span className="live-run-detail" title={detail}>{detail}</span>}
      <span className="live-run-numbers">
        {!!failed && <span className="live-run-failed">{failed} 项失败</span>}
        {!!count && <span title="本轮保留的执行记录，较早的步骤可能已省略">{count} 步</span>}
        {Number.isFinite(run.startedAt) && <RunClock startedAt={run.startedAt}/>}
      </span>
      {!!count && <ChevronUp size={13} aria-hidden="true"/>}
    </button>
    {open && !!count && <section className="live-run-log" id={panel} aria-label="本轮执行记录">
      <header>本轮近期操作<small>最新在前</small></header>
      <ul className="run-activity-list">{steps.map(item =>
        <ActivityRow key={item.id} item={item} live waiting={waiting}/>)}</ul>
    </section>}
  </div>;
}
