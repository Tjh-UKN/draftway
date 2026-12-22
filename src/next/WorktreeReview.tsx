import {memo, useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {CircleAlert, GitBranch, GitCommitHorizontal, LoaderCircle, RefreshCw, Trash2} from 'lucide-react';
import {latestRun, statusNames, type AgentSession, type WorkbenchState} from './core';
import {useAgentRuntime} from './NativeAgents';
import {treeApply, treeDiff, treeRemove, treeReview, type TreeReview, type WorktreeInfo} from './worktrees';
import {Dialog} from './ui';
import './worktree-review.css';

type Props = {
  session: AgentSession; state: WorkbenchState;
  onClose: () => void; onRemoved: () => void; onPeer?: (id: string) => void;
};
type Action = 'apply' | 'remove';
type Confirmation = {action: Action; paths?: string[]};
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

// Undefined is the native all-files operation. An empty list must never map to it.
function sameScope(a?: string[], b?: string[]) {
  return a === b || (!!a && !!b && a.length === b.length && a.every((path, i) => path === b[i]));
}

// Preflight returns a fresh review object. Reuse the already displayed patch
// while its digest is unchanged so a confirmation never clears the reader.
const Patch = memo(function Patch({id, path, digest}: {id: string; path: string; digest: string}) {
  const [patch, setPatch] = useState<string>();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    setError('');
    setPatch(undefined);
    void treeDiff(id, path, digest).then(text => {
      if (active) setPatch(text);
    }, reason => {
      if (active) setError(errorText(reason));
    });
    return () => {active = false;};
  }, [id, path, digest, retry]);
  if (error) return <p className="tree-error" role="alert">读取差异失败，请刷新后重试。{error}
    <button type="button" className="text-button" onClick={() => setRetry(n => n + 1)}>重读差异</button>
  </p>;
  if (patch === undefined) return <p className="tree-empty" role="status">正在读取差异…</p>;
  if (!patch) return <p className="tree-empty">没有可显示的文本差异。</p>;
  // Render a single text node for unusually large patches, keeping all lines selectable.
  if (patch.length > 250000 || patch.split('\n', 3001).length > 3000) return <pre aria-label="文件差异">{patch}</pre>;
  return <pre aria-label="文件差异">{patch.split('\n').map((line, i) => {
    const kind = /^(?:diff --git |index |@@|--- |\+\+\+ )/.test(line) ? 'meta' :
      line.startsWith('+') ? 'add' : line.startsWith('-') ? 'remove' : undefined;
    return <span key={i} data-kind={kind}>{line}{'\n'}</span>;
  })}</pre>;
});

function blockReason(review: TreeReview | undefined, action: Action, conflict?: string) {
  if (!review) return '请先刷新工作树。';
  if (action === 'remove') return review.clean ? '' : '工作树含未提交或被忽略的文件，无法移除。';
  if (review.applied) return '原目录已包含这批改动。';
  if (!review.files.length) return '没有可应用的改动。';
  return conflict || '';
}

export function WorktreeReview(props: Props) {
  const tree = props.session.worktree;
  if (!tree || tree.removed) return <Dialog title="工作树审查" onClose={props.onClose}>
    <p>{tree?.removed ? '工作树已移除。分支和会话记录仍保留。' : '本会话没有独立工作树。'}</p>
  </Dialog>;
  return <ReviewBody key={props.session.id} {...props} tree={tree}/>;
}

function ReviewBody({session, state, tree, onClose, onRemoved, onPeer}: Props & {tree: WorktreeInfo}) {
  const {id} = session;
  const runtime = useAgentRuntime();
  const [review, setReview] = useState<TreeReview>();
  const [path, setPath] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState<'read' | Action>();
  const [confirm, setConfirm] = useState<Confirmation>();
  const [included, setIncluded] = useState<ReadonlySet<string>>();
  const [checkedPaths, setCheckedPaths] = useState<string[]>();
  const revision = useRef(0);
  const writing = useRef(false);
  const current = latestRun(state, id);
  const blocked = runtime?.readOnly ? '当前工作区为只读。' :
    current?.state === 'running' || current?.state === 'needs_input' || session.requests?.length ? '请等本轮结束后再操作。' :
    session.queuedMessages?.length ? '请先处理本会话的排队消息。' : '';
  const file = review?.files.find(item => item.path === path) ?? review?.files[0];
  const byId = useMemo(() => new Map(state.sessions.map(item => [item.id, item])), [state.sessions]);
  const peers = state.sessions.filter(item => item.id !== id && item.worktree?.batch === tree.batch);
  const overlaps = review?.files.filter(item => item.overlaps.length) ?? [];
  const total = review?.files.length ?? 0;
  const paths = useMemo(() => {
    if (!review || !included) return undefined;
    const subset = review.files.filter(item => included.has(item.path)).map(item => item.path);
    return subset.length === review.files.length ? undefined : subset;
  }, [review, included]);
  const count = paths?.length ?? total;
  const deletions = confirm?.action === 'apply' && review
    ? review.files.filter(item => item.status === 'D' && (!included || included.has(item.path))).length : 0;
  const baseline = review?.baseline || tree.base;
  const conflict = sameScope(paths, checkedPaths) ? review?.conflict : undefined;
  const locked = !!busy || !!confirm || !total || !!review?.applied;
  const applyBlock = blocked || blockReason(review, 'apply', conflict) || (!count ? '请选择要应用的文件。' : '');
  const removeBlock = blocked || blockReason(review, 'remove');

  function select(next?: ReadonlySet<string>) {
    if (locked) return;
    setIncluded(next);
    setError('');
    setNotice('');
  }
  function toggle(name: string) {
    const next = new Set(included ?? review?.files.map(item => item.path));
    if (next.has(name)) next.delete(name);
    else next.add(name);
    select(next.size === total ? undefined : next);
  }

  const refresh = useCallback(async (previous?: TreeReview, selection?: string[], action?: Action) => {
    if (writing.current) return;
    if (action === 'apply' && selection?.length === 0) return;
    const scope = selection?.length && action !== 'remove' ? selection : undefined;
    const ticket = ++revision.current;
    setBusy('read');
    setError('');
    setConfirm(undefined);
    try {
      const next = scope ? await treeReview(id, scope) : await treeReview(id);
      if (ticket !== revision.current) return;
      setReview(next);
      setCheckedPaths(scope);
      if (previous && (next.digest !== previous.digest || next.head !== previous.head || next.baseline !== previous.baseline)) {
        // Never expand a user's explicit subset to include new files on refresh.
        setIncluded(selection ? new Set() : undefined);
        setPath('');
        if (action || selection?.length) setError('工作树有新改动，请重新审查后再操作。' + (selection ? '已清空勾选。' : ''));
      } else if (action && previous) {
        const issue = blockReason(next, action, next.conflict);
        if (!issue) setConfirm({action, paths: scope});
        else if (issue !== next.conflict) setError(issue);
      }
    } catch (reason) {
      if (ticket === revision.current) {
        setReview(undefined);
        if (selection) setIncluded(new Set());
        setError('检查工作树失败。' + errorText(reason));
      }
    } finally {
      if (ticket === revision.current) setBusy(undefined);
    }
  }, [id]);
  useEffect(() => {
    const ticket = revision.current;
    queueMicrotask(() => {if (ticket === revision.current) void refresh();});
    return () => {revision.current++;};
  }, [refresh]);
  useEffect(() => {if (blocked) setConfirm(undefined);}, [blocked, confirm]);

  async function perform() {
    if (writing.current || busy || !confirm || !review) return;
    if (confirm.action === 'apply' ? applyBlock || !sameScope(paths, confirm.paths) : removeBlock) return;
    writing.current = true;
    setBusy(confirm.action);
    setConfirm(undefined);
    setError('');
    setNotice('');
    try {
      if (confirm.action === 'remove') {
        await treeRemove(id, review.digest);
        onRemoved();
        return;
      }
      if (confirm.paths) await treeApply(id, review.digest, confirm.paths);
      else await treeApply(id, review.digest);
      setNotice('已应用 ' + count + ' 个文件到原目录，尚未提交。工作树和分支已保留。');
      setPath('');
      setIncluded(new Set());
      setReview(undefined);
    } catch (reason) {
      setReview(undefined);
      if (paths) setIncluded(new Set());
      setError((confirm.action === 'remove' ? '移除失败。' : '应用失败。') + errorText(reason) + ' 请刷新后重试。');
      return;
    } finally {
      writing.current = false;
      setBusy(undefined);
    }
    await refresh();
  }

  return <Dialog title="工作树审查" className="tree-review" onClose={() => {if (!writing.current) onClose();}}>
    <div className="tree-summary">
      <GitBranch size={15} aria-hidden="true"/><strong title={tree.branch}>{session.title}</strong>
      <GitCommitHorizontal size={15} aria-hidden="true"/>
      <span>{review?.appliedCount ? '增量基线' : '基线'} <code title={baseline}>{baseline.slice(0, 10)}</code> · {review?.appliedCount
        ? '已应用 ' + review.appliedCount + ' 次' : tree.mode === 'tracked' ? '含已跟踪改动' : '从 HEAD 创建'}</span>
      {review && <span>当前 <code title={review.head}>{review.head.slice(0, 10)}</code></span>}
      <button type="button" className="text-button" disabled={!!busy} onClick={() => {setNotice('');void refresh(review, paths);}}>
        <RefreshCw size={13} className={busy === 'read' ? 'spinning' : undefined}/>刷新
      </button>
    </div>
    <dl className="tree-paths">
      <dt>分支</dt><dd title={tree.branch}><code>{tree.branch}</code></dd>
      <dt>工作树</dt><dd title={tree.cwd}>{tree.cwd}</dd>
      <dt>原目录</dt><dd title={tree.root}>{tree.root}</dd>
    </dl>
    {peers.length > 0 && <details className="tree-peers">
      <summary>同批其他会话 {peers.length} 个 · 路径重叠 {overlaps.length} 处</summary>
      {peers.map(item => <div key={item.id}>
        {onPeer && !item.worktree?.removed
          ? <button type="button" className="text-button" title={item.worktree?.branch} aria-label={'审查 ' + item.title}
            disabled={!!busy || !!confirm} onClick={() => onPeer(item.id)}>{item.title}</button>
          : <span title={item.worktree?.branch}>{item.title}</span>}
        <span>{item.worktree?.removed ? '已移除' : statusNames[latestRun(state, item.id)?.state ?? 'idle']}</span>
        <span>{overlaps.filter(f => f.overlaps.includes(item.id)).length} 个共同文件</span>
      </div>)}
    </details>}
    <section className="tree-inspector">
      <nav aria-label="工作树改动" onKeyDown={event => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        if (!(event.target instanceof HTMLButtonElement)) return;
        const buttons = Array.from(event.currentTarget.querySelectorAll('button'));
        const next = buttons[buttons.indexOf(event.target) + (event.key === 'ArrowDown' ? 1 : -1)];
        if (next) {event.preventDefault();next.focus();next.click();}
      }}>
        <label className="tree-select" title={count === total ? '取消全选' : '全选文件'}>
          <input type="checkbox" aria-label="全选文件" checked={!!total && count === total} disabled={locked}
            ref={el => {if (el) el.indeterminate = count > 0 && count < total;}}
            onChange={event => select(event.target.checked ? undefined : new Set())}/>
          <span>{review?.appliedCount ? '剩余改动' : '文件改动'}</span>
          <span aria-live="polite">{review ? '已选 ' + count + ' / ' + total : '…'}</span>
        </label>
        {review?.files.map(item => <div className="tree-choice" key={item.path}>
          <label title={'选择文件 ' + item.path}>
            <input type="checkbox" aria-label={'选择文件 ' + item.path} checked={!included || included.has(item.path)}
              disabled={locked} onChange={() => toggle(item.path)}/>
          </label>
          <button type="button" aria-current={file === item ? 'true' : undefined}
            title={item.path} onClick={() => setPath(item.path)}>
            <code>{item.status}</code><span>{item.path}</span>
            {item.overlaps.length > 0 && <CircleAlert size={13} aria-label="路径重叠"/>}
          </button>
        </div>)}
      </nav>
      <div className="tree-content">
        {file && review ? <>
          <div className="tree-file" title={file.path}>{file.path}</div>
          {file.overlaps.length > 0 && <p className="tree-warning">也修改了此路径的会话 · {file.overlaps.map(other => byId.get(other)?.title || other).join('、')}</p>}
          <Patch key={JSON.stringify([file.path, review.digest])} id={id} path={file.path} digest={review.digest}/>
        </> : <p className="tree-empty">{busy ? '正在检查工作树…' : review?.applied ? '改动已全部应用，可回到会话继续工作。' :
          review ? '与基线一致。' : '无法显示改动。'}</p>}
      </div>
    </section>
    <div className="tree-notes">
      {review?.warning && <p className="tree-warning">{review.warning}</p>}
      {conflict && <p className="tree-error" role="alert">原目录存在冲突，请改选文件或处理后刷新。{conflict}</p>}
      {review && !review.clean && <p>工作树有未提交的改动或被忽略的文件，请先处理后再移除。</p>}
      {review && !!total && !count && <p>还有 {total} 个文件未应用。勾选文件后可继续检查并应用。</p>}
      {blocked && <p role="status">{blocked}</p>}
      {error && <p className="tree-error" role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
    </div>
    {confirm && <p role="alert" className="tree-warning tree-confirm">
      {confirm.action === 'apply' ? '将 ' + count + ' 个文件的改动应用到原目录，不自动提交。' +
        (deletions ? '其中将删除 ' + deletions + ' 个文件。' : '') +
        (count < total ? '其余 ' + (total - count) + ' 个文件保留在工作树中。' : '') + '遇到冲突将停止。' :
        '将移除独立工作树目录，保留分支和会话记录。移除后不能在此会话继续执行。'}
      <code>{confirm.action === 'apply' ? tree.root : tree.cwd}</code>
    </p>}
    <footer className="tree-controls">
      {busy && <span role="status"><LoaderCircle size={14} className="spinning"/>
        {busy === 'read' ? '正在检查…' : busy === 'apply' ? '正在应用…' : '正在移除…'}</span>}
      {confirm ? <>
        <button type="button" className="outline-button" onClick={() => setConfirm(undefined)}>取消</button>
        <button type="button" className={'primary-button' + (confirm.action === 'remove' ? ' danger-button' : '')}
          disabled={!!busy || !!(confirm.action === 'remove' ? removeBlock : applyBlock)} onClick={() => void perform()}>
          {confirm.action === 'apply' ? '确认应用到原目录' : '确认移除工作树'}
        </button>
      </> : <>
        <button type="button" className="text-button danger-text" title={removeBlock || '移除干净的工作树，保留分支'}
          disabled={!!busy || !!removeBlock} onClick={() => void refresh(review, paths, 'remove')}><Trash2 size={13}/>移除工作树</button>
        <button type="button" className="outline-button" title={applyBlock || '应用前重新检查改动和冲突'}
          disabled={!!busy || !!applyBlock} onClick={() => void refresh(review, paths, 'apply')}>
          {review?.applied ? '已应用' : '检查并应用'}
        </button>
        <button type="button" className="primary-button" data-dialog-initial-focus disabled={busy === 'apply' || busy === 'remove'}
          onClick={onClose}>保留工作树</button>
      </>}
    </footer>
  </Dialog>;
}
