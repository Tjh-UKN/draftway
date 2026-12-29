import {useEffect, useId, useMemo, useRef, useState} from 'react';
import {invoke, isTauri} from '@tauri-apps/api/core';
import {ArrowUpRight, CircleCheck, CircleDot, Link2, ListTodo, MessageCircle, MessageSquare, Power, RefreshCw, Search, UserRound, X} from 'lucide-react';
import type {IssueLink} from '../../next/issue-work';
import {Dialog} from '../../next/ui';
import {filterIssues, normalizeRepository, relationLabels, type AccountIssueSnapshot, type DisplayedIssue, type IssuePlatform, type IssueRepository, type IssueState} from './model';
import {useIssueRepositories} from './useIssueRepositories';
import './issue-board.css';

const refreshInterval = 5 * 60_000;
const dateFormat = new Intl.DateTimeFormat('zh-CN', {month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false});
const selectedKey = 'draftway-issue-board-selected-repositories';
const previousRepositoryPrefix = 'draftway-issue-board-repository:';

type StateFilter = IssueState | 'all';
interface ReadResult<T> {request: string; data?: T; at?: number; busy: boolean; error: string}
type IssueAgent = 'codex' | 'claude' | 'pi';

export interface IssueBoardActions {
  workspaces: readonly {id: string; name: string; nodes: readonly {id: string; title: string}[]}[];
  activeWorkspaceId: string;
  agents: readonly IssueAgent[];
  readOnly: boolean;
  links: (issue: DisplayedIssue) => readonly IssueLink[];
  createTask: (issue: DisplayedIssue, workspaceId: string) => void;
  linkNode: (issue: DisplayedIssue, workspaceId: string, nodeId: string) => void;
  createDraft: (issue: DisplayedIssue, workspaceId: string, nodeId: string | null, backend: IssueAgent) => void;
  openLink: (link: IssueLink) => void;
}

const agentLabels: Record<IssueAgent, string> = {codex: 'Codex', claude: 'Claude Code', pi: 'Pi'};
const stateLabels: Record<IssueState, string> = {open: '进行中', closed: '已关闭'};

function readSelectedRepositories(): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(selectedKey) ?? '[]');
    if (Array.isArray(saved)) {
      const selected = new Map<string, string>();
      for (const value of saved) {
        const address = typeof value === 'string' ? normalizeRepository(value) : null;
        if (address) selected.set(address.toLowerCase(), address);
      }
      return [...selected.values()];
    }
  } catch { /* Work with an empty selection when storage is unavailable. */ }
  return [];
}

function readPreviousRepositories() {
  const repositories = new Map<string, string>();
  try {
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (!key?.startsWith(previousRepositoryPrefix)) continue;
      const address = normalizeRepository(localStorage.getItem(key) ?? '');
      if (address) repositories.set(address.toLowerCase(), address);
    }
  } catch { /* These entries are only suggestions. */ }
  return repositories;
}

function repositoryAddress({platform, repo}: IssueRepository) {
  return normalizeRepository(`${platform === 'GitHub' ? 'github.com' : 'gitcode.com'}/${repo}`);
}

function repositoryLabel(address: string) {
  return `${address.startsWith('github.com/') ? 'GitHub' : 'GitCode'} · ${address.slice(address.indexOf('/') + 1)}`;
}

function useIssues<T>(command: string, args: Record<string, unknown>, enabled: boolean) {
  const request = JSON.stringify(args);
  const canLoad = isTauri() && enabled;
  const [result, setResult] = useState<ReadResult<T>>();
  const refresh = useRef(() => {});
  useEffect(() => {
    if (!canLoad) return;
    let active = true;
    let pending = false;
    let nextRead = 0;
    let timer: number | undefined;

    function schedule() {
      window.clearTimeout(timer);
      if (active && !pending && !document.hidden) {
        timer = window.setTimeout(load, Math.max(0, nextRead - Date.now()));
      }
    }

    async function load() {
      if (!active || pending || document.hidden) return;
      window.clearTimeout(timer);
      pending = true;
      setResult(previous => ({
        ...(previous?.request === request ? previous : undefined), request, busy: true, error: '',
      }));
      try {
        const data = await invoke<T>(command, args);
        if (active) setResult({request, data, at: Date.now(), busy: false, error: ''});
      } catch (error) {
        if (active) setResult(previous => ({
          ...previous, request, busy: false, error: String(error),
        }));
      } finally {
        pending = false;
        nextRead = Date.now() + refreshInterval;
        schedule();
      }
    }

    refresh.current = () => { void load(); };
    document.addEventListener('visibilitychange', schedule);
    schedule();
    return () => {
      active = false;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', schedule);
      refresh.current = () => {};
    };
  }, [args, canLoad, command, request]);

  const current = result?.request === request ? result : undefined;
  return {...current, busy: canLoad && (current?.busy ?? true), refresh: () => refresh.current()};
}

export function IssueBoardCard({enabled, onToggle, onOpen}: {enabled: boolean; onToggle: () => void; onOpen: () => void}) {
  if (!isTauri()) return null;
  return <article className="plugin-card issue-board-card">
    <header>
      <CircleDot size={18}/>
      <div><strong>Issue 看板</strong><span>内置插件 · {enabled ? '已启用' : '已停用'}</span></div>
      {enabled && <button type="button" className="plugin-button primary" onClick={onOpen}>打开看板</button>}
      <button type="button" className="plugin-button" onClick={onToggle}><Power size={13}/>{enabled ? '停用' : '启用'}</button>
    </header>
    <p>查看 GitHub 和 GitCode Issue，并关联 Draftway 节点和会话。</p>
  </article>;
}

export function IssueBoardDialog({repositories = [], actions, onClose}: {
  repositories?: readonly IssueRepository[]; actions: IssueBoardActions; onClose: () => void;
}) {
  const [selectedRepos, setSelectedRepos] = useState(readSelectedRepositories);
  const [discoveredRepos, setDiscoveredRepos] = useState(readPreviousRepositories);
  const [draft, setDraft] = useState('');
  const [repoError, setRepoError] = useState('');
  const [openError, setOpenError] = useState('');
  const [scope, setScope] = useState<'mine' | 'repositories'>('mine');
  const [platform, setPlatform] = useState<IssuePlatform | ''>('');
  const [state, setState] = useState<StateFilter>('open');
  const [accountState, setAccountState] = useState<StateFilter>('open');
  const [query, setQuery] = useState('');
  const [selection, setSelection] = useState<DisplayedIssue>();
  const searchInput = useRef<HTMLInputElement>(null);
  const actionTrigger = useRef<HTMLButtonElement>(null);
  const mine = scope === 'mine';
  const accountArgs = useMemo(() => ({state: accountState}), [accountState]);
  const account = useIssues<AccountIssueSnapshot>('issue_board_load_mine', accountArgs, true);
  const repoIssues = useIssueRepositories(selectedRepos, state, !mine);
  const {busy, at, refresh} = mine ? account : repoIssues;
  const sources = account.data?.sources;
  const visibleSources = sources?.filter(source => !platform || source.platform === platform);
  const hasData = mine ? Boolean(account.data) : repoIssues.sources.some(source => source.data);
  const accountError = mine ? account.error : undefined;

  useEffect(() => {
    try { localStorage.setItem(selectedKey, JSON.stringify(selectedRepos)); }
    catch { /* The selection remains available for this session. */ }
  }, [selectedRepos]);

  useEffect(() => {
    if (!sources) return;
    setDiscoveredRepos(previous => {
      const next = new Map(previous);
      for (const source of sources) {
        for (const issue of source.issues) {
          const address = repositoryAddress({platform: source.platform, repo: issue.repo});
          if (address) next.set(address.toLowerCase(), address);
        }
      }
      return next.size > previous.size ? next : previous;
    });
  }, [sources]);

  const candidates = useMemo(() => {
    const next = new Map(discoveredRepos);
    for (const repository of repositories) {
      const address = repositoryAddress(repository);
      if (address) next.set(address.toLowerCase(), address);
    }
    for (const address of selectedRepos) next.set(address.toLowerCase(), address);
    return [...next.values()].sort((a, b) => repositoryLabel(a).localeCompare(repositoryLabel(b)));
  }, [discoveredRepos, repositories, selectedRepos]);
  const selectedKeys = new Set(selectedRepos.map(address => address.toLowerCase()));
  const issues = useMemo(() => {
    const rows = mine
      ? (visibleSources ?? []).flatMap(source => source.issues.map(issue => ({...issue, platform: source.platform})))
      : repoIssues.sources.flatMap(({data}) => data
        ? data.issues.map(issue => ({...issue, platform: data.platform, repo: data.repo}))
        : []);
    const unique = new Map(rows.map(issue => [issue.url.toLowerCase(), issue]));
    return [...unique.values()].sort((a, b) => (Date.parse(b.updated) || 0) - (Date.parse(a.updated) || 0));
  }, [mine, visibleSources, repoIssues.sources]);
  const filtered = filterIssues(issues, query);
  const selectedIssue = selection && (issues.find(issue => issue.url === selection.url) ?? selection);

  function closeIssue() {
    setSelection(undefined);
    requestAnimationFrame(() => {
      const trigger = actionTrigger.current;
      (trigger?.isConnected ? trigger : searchInput.current)?.focus({preventScroll: true});
    });
  }

  function addRepository(address: string) {
    setSelectedRepos(previous => previous.some(repo => repo.toLowerCase() === address.toLowerCase())
      ? previous : [...previous, address]);
    setDiscoveredRepos(previous => new Map(previous).set(address.toLowerCase(), address));
    setDraft('');
    setRepoError('');
    setOpenError('');
  }

  function removeRepository(address: string) {
    setSelectedRepos(previous => previous.filter(repo => repo !== address));
    setOpenError('');
  }

  function switchScope(value: 'mine' | 'repositories') {
    setScope(value);
    if (value === 'mine') setAccountState(state);
    setOpenError('');
  }

  async function openIssue(url: string) {
    setOpenError('');
    try { await invoke('open_external_url', {url}); }
    catch (error) { setOpenError(String(error)); }
  }

  const empty = !isTauri() ? '请在 Draftway 桌面版打开看板。'
    : !mine && selectedRepos.length === 0 ? '选择或输入仓库后将自动获取 Issue。'
    : busy ? '正在获取 Issue…'
    : accountError && !hasData ? '获取失败，可重新刷新。'
    : mine && !visibleSources?.some(source => !source.error) ? '暂时无法读取所选平台的 Issue。'
    : !mine && !hasData ? '暂时无法读取所选仓库的 Issue。'
    : '没有符合条件的 Issue';

  return <>
    <Dialog title="Issue 看板" className="issue-board" onClose={onClose}>
    {mine && <div className="issue-board-source">
      <span className="issue-board-source-icon"><UserRound size={19}/></span>
      <div className="issue-board-source-info">
        <strong>账号关联的 Issue</strong>
        <span>{sources?.map(({platform, login, error}) => `${platform} ${login ? `@${login}` : error ? '暂不可用' : '未识别账号'}`).join(' · ') || 'GitHub · GitCode'}</span>
      </div>
    </div>}
    <div className="issue-board-filters">
      <div className="issue-board-scope" role="group" aria-label="Issue 归属">
        <button type="button" aria-pressed={mine} onClick={() => switchScope('mine')}>与我有关</button>
        <button type="button" aria-pressed={!mine} onClick={() => switchScope('repositories')}>多个仓库</button>
      </div>
      <label className="issue-board-search">
        <Search size={15}/><input ref={searchInput} data-dialog-initial-focus placeholder="搜索编号、标题、标签或账号" aria-label="搜索 Issue" value={query} onChange={event => setQuery(event.target.value)}/>
      </label>
      {mine && <select value={platform} onChange={event => setPlatform(event.target.value as IssuePlatform | '')} aria-label="平台">
        <option value="">全部平台</option><option value="GitHub">GitHub</option><option value="GitCode">GitCode</option>
      </select>}
      <select value={state} onChange={event => {
        const next = event.target.value as StateFilter;
        setState(next);
        if (mine) setAccountState(next);
      }} aria-label="Issue 状态">
        <option value="open">进行中</option><option value="closed">已关闭</option><option value="all">全部状态</option>
      </select>
      <button type="button" className="issue-board-button" disabled={busy || (!mine && selectedRepos.length === 0) || !isTauri()} onClick={refresh}><RefreshCw size={14}/>刷新</button>
    </div>
    {!mine && <section className="issue-board-repo-picker">
      <label>仓库
        <select value="" onChange={event => addRepository(event.target.value)}>
          <option value="" disabled>{candidates.length ? '选择要添加的仓库' : '暂无已发现的仓库'}</option>
          {candidates.map(address => <option key={address} value={address} disabled={selectedKeys.has(address.toLowerCase())}>{repositoryLabel(address)}</option>)}
        </select>
      </label>
      <form className="issue-board-repo-form" onSubmit={event => {
        event.preventDefault();
        const address = normalizeRepository(draft);
        if (address) addRepository(address);
        else setRepoError('请输入 GitHub 或 GitCode 的仓库地址。');
      }}>
        <label>仓库地址<input value={draft} onChange={event => {
          setDraft(event.target.value);
          setRepoError('');
        }} placeholder="github.com/组织/仓库 或 gitcode.com/组织/仓库" spellCheck={false}/></label>
        <button type="submit" className="issue-board-button issue-board-primary" disabled={!draft.trim()}>添加仓库</button>
      </form>
      {repoError && <p className="issue-board-error" role="alert">{repoError}</p>}
      {selectedRepos.length > 0 && <div className="issue-board-selected" role="group" aria-label="已选仓库">
        {selectedRepos.map(address => <span key={address} className="issue-board-repo-chip">
          {repositoryLabel(address)}
          <button type="button" aria-label={`移除 ${repositoryLabel(address)}`} onClick={() => removeRepository(address)}><X size={14}/></button>
        </span>)}
      </div>}
    </section>}
    {accountError && <p className="issue-board-error" role="alert">{accountError}{hasData && '。正在显示上次获取的 Issue。'}</p>}
    {openError && <p className="issue-board-error" role="alert">{openError}</p>}
    {mine ? visibleSources?.map(source => <div key={source.platform}>
      {source.error && <p className="issue-board-error" role="alert">{source.platform} · {source.error}</p>}
      {source.warnings.map((warning, index) => <p key={index} className="issue-board-warning">{source.platform} · {warning}</p>)}
    </div>) : repoIssues.sources.map(source => <div key={source.address}>
      {source.error && <p className="issue-board-error" role="alert">{repositoryLabel(source.address)} · {source.error}{source.data && '。正在显示上次获取的 Issue。'}</p>}
      {source.data?.warnings.map((warning, index) => <p key={index} className="issue-board-warning">{repositoryLabel(source.address)} · {warning}</p>)}
    </div>)}
    <div className="issue-board-results" aria-busy={busy}>
      {filtered.length
        ? <ul aria-label="Issue 列表">{filtered.map(issue => <IssueRow issue={issue} key={issue.url}
            linkCount={actions.links(issue).length} onOpenOriginal={() => void openIssue(issue.url)} onSelect={trigger => {
              actionTrigger.current = trigger;
              setSelection(issue);
            }}/>)}</ul>
        : <div className="issue-board-empty"><CircleDot size={24}/><p role="status">{empty}</p></div>}
    </div>
    <footer className="issue-board-footer">
      <span>{hasData ? `显示 ${filtered.length} 条 Issue` : ''}</span>
      <span role="status">{busy ? '正在同步…' : at ? `更新于 ${dateFormat.format(at)} · 每 5 分钟刷新` : ''}</span>
    </footer>
    </Dialog>
    {selectedIssue && <Dialog title="Issue 详情" className="issue-board-action-dialog" onClose={closeIssue}>
      <IssueDetail key={selectedIssue.url} issue={selectedIssue} actions={actions}/>
    </Dialog>}
  </>;
}

function IssueDetail({issue, actions}: {issue: DisplayedIssue; actions: IssueBoardActions}) {
  const [workspaceId, setWorkspaceId] = useState(actions.activeWorkspaceId);
  const [nodeId, setNodeId] = useState('');
  const [agent, setAgent] = useState<IssueAgent>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const workspace = actions.workspaces.find(item => item.id === workspaceId) ?? actions.workspaces[0];
  const node = workspace && workspace.id === workspaceId ? workspace.nodes.find(item => item.id === nodeId) : undefined;
  const backend = agent && actions.agents.includes(agent) ? agent : actions.agents[0];
  const links = actions.links(issue);
  const linked = workspace && node && links.some(link => link.kind === 'node' && link.workspaceId === workspace.id && link.id === node.id);
  const updated = Date.parse(issue.updated);

  function run(action: () => void, success = '') {
    setError('');
    setNotice('');
    try {
      action();
      setNotice(success);
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  }

  async function openOriginal() {
    setError('');
    try { await invoke('open_external_url', {url: issue.url}); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  }

  return <div className="issue-board-detail">
    <div className="issue-board-detail-title">
      <span>{[issue.platform, issue.repo, `#${issue.number}`].filter(Boolean).join(' · ')}</span>
      <h3 data-dialog-initial-focus tabIndex={-1}>{issue.title}</h3>
    </div>
    <section className="issue-board-detail-status" aria-label="Issue 状态">
      <span className="issue-board-state" data-state={issue.state}>{stateLabels[issue.state]}</span>
      {Number.isFinite(updated) && <time title={issue.updated} dateTime={issue.updated}>更新于 {dateFormat.format(updated)}</time>}
      <span>{issue.comments} 条评论</span>
      {issue.assignees.length > 0 && <span>经办人 {issue.assignees.map(assignee => '@' + assignee).join('、')}</span>}
      {issue.labels.map(label => <span className="issue-board-label" key={label}>{label}</span>)}
    </section>
    <section className="issue-board-detail-actions" aria-label="在 Draftway 继续">
      <div className="issue-board-action-row">
        <label>目标工作区<select value={workspace?.id ?? ''} onChange={event => { setWorkspaceId(event.target.value); setNodeId(''); setError(''); setNotice(''); }}>
          {actions.workspaces.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>
        <button type="button" className="issue-board-button issue-board-primary" disabled={actions.readOnly || !workspace}
          onClick={() => workspace && run(() => actions.createTask(issue, workspace.id), '任务已添加')}><ListTodo size={15}/>新建任务</button>
      </div>
      <div className="issue-board-action-row">
        <label>地图节点<select value={node?.id ?? ''} onChange={event => { setNodeId(event.target.value); setError(''); setNotice(''); }}>
          <option value="">选择节点（可选）</option>
          {workspace?.nodes.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
        </select></label>
        <button type="button" className="issue-board-button" disabled={actions.readOnly || !workspace || !node || linked}
          onClick={() => workspace && node && run(() => actions.linkNode(issue, workspace.id, node.id), '已关联节点')}><Link2 size={15}/>{linked ? '已关联' : '关联节点'}</button>
      </div>
      <div className="issue-board-action-row">
        <label>执行器<select value={backend ?? ''} disabled={!backend} onChange={event => setAgent(event.target.value as IssueAgent)}>
          {!backend && <option value="">暂无可用执行器</option>}
          {actions.agents.map(item => <option key={item} value={item}>{agentLabels[item]}</option>)}
        </select></label>
        <button type="button" className="issue-board-button" disabled={actions.readOnly || !workspace || !backend}
          onClick={() => workspace && backend && run(() => actions.createDraft(issue, workspace.id, node?.id ?? null, backend), '草稿已创建')}><MessageSquare size={15}/>新建会话草稿</button>
      </div>
      {actions.readOnly && <p className="issue-board-warning">工作台尚未就绪或处于只读状态。</p>}
      {error && <p className="issue-board-error" role="alert">{error}</p>}
      {notice && <p className="issue-board-action-status" role="status">{notice}</p>}
    </section>
    {links.length > 0 && <section className="issue-board-detail-links" aria-labelledby="issue-board-links-heading">
      <h4 id="issue-board-links-heading">Draftway 关联</h4>
      <ul>{links.map(link => <li key={`${link.kind}/${link.workspaceId}/${link.id}`}>
        <button type="button" onClick={() => run(() => actions.openLink(link))}>
          {link.kind === 'node' ? <ListTodo size={15}/> : <MessageSquare size={15}/>}
          <span><strong>{link.title}</strong><small>{link.workspaceName}</small></span>
          <span className="issue-board-link-action">{link.kind === 'node' ? '打开节点' : '打开会话'}</span>
        </button>
      </li>)}</ul>
    </section>}
    <div><button type="button" className="issue-board-button" onClick={() => void openOriginal()}>打开原帖<ArrowUpRight size={14}/></button></div>
  </div>;
}

function IssueRow({issue, linkCount, onSelect, onOpenOriginal}: {
  issue: DisplayedIssue; linkCount: number; onSelect: (trigger: HTMLButtonElement) => void; onOpenOriginal: () => void;
}) {
  const metadataId = useId();
  const Status = issue.state === 'open' ? CircleDot : CircleCheck;
  const status = stateLabels[issue.state];
  const update = Date.parse(issue.updated);
  const validUpdate = Number.isFinite(update);
  return <li className="issue-board-entry">
    <button type="button" className="issue-board-row" aria-haspopup="dialog" aria-label={`查看 Issue #${issue.number} · ${issue.title}`}
      aria-describedby={metadataId} onClick={event => onSelect(event.currentTarget)}>
      <span className="issue-board-state-icon" data-state={issue.state} aria-hidden="true"><Status size={18}/></span>
      <span className="issue-board-row-body">
        <strong>{issue.title}</strong>
        <span className="issue-board-row-meta" id={metadataId}>
          <span className="issue-board-state" data-state={issue.state}>{status}</span>
          {issue.repo && <span className="issue-board-repository">{issue.platform} · {issue.repo}</span>}
          <span>#{issue.number}</span>
          {issue.author && <span className="issue-board-author">由 @{issue.author} 创建</span>}
          {issue.assignees.length > 0 && <span>经办人 {issue.assignees.map(assignee => '@' + assignee).join('、')}</span>}
          {issue.relations.map(relation => <span key={relation} className="issue-board-relation">{relationLabels[relation]}</span>)}
          {issue.labels.map(label => <span className="issue-board-label" key={label}>{label}</span>)}
        </span>
      </span>
      <span className="issue-board-row-side">
        <span className="issue-board-linked" title={linkCount > 0 ? `${linkCount} 条 Draftway 关联` : undefined}>
          {linkCount > 0 && <>已关联 {linkCount > 99 ? '99+' : linkCount}</>}
        </span>
        <span className="issue-board-comment" aria-label={`${issue.comments} 条评论`}><MessageCircle size={13}/>{issue.comments}</span>
        {validUpdate && <time title={issue.updated} dateTime={issue.updated}>{dateFormat.format(update)}</time>}
      </span>
    </button>
    <button type="button" className="issue-board-button issue-board-open-original" title="打开原帖"
      aria-label={`打开原帖 #${issue.number} · ${issue.title}`} onClick={onOpenOriginal}>
      <ArrowUpRight size={16} aria-hidden="true"/>
    </button>
  </li>;
}
