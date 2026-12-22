import {useCallback,useEffect,useMemo,useState} from 'react';
import {invoke,isTauri} from '@tauri-apps/api/core';
import {listen} from '@tauri-apps/api/event';
import {ArrowUpRight,GitPullRequest,Power,RefreshCw,Search,Unlink} from 'lucide-react';
import {Dialog} from '../../next/ui';
import type {WorkbenchState} from '../../next/core';
import {ciLabel,filtered,needsAction,progress,sessionIndex,sessionKey,type Check,type Pull,type Snapshot} from './model';
import './monitor.css';

const initial:Snapshot={enabled:false,revision:-1,sources:{},links:{},busy:false,error:''};
export function useMonitor(){
  const [data,setData]=useState(initial);
  const [failure,setFailure]=useState('');
  const accept=useCallback((next:Snapshot)=>setData(prev=>next.revision>=prev.revision?next:prev),[]);
  const update=useCallback(async (args:{enabled?:boolean;refresh?:boolean}={})=>{
    setFailure('');
    try{accept(await invoke<Snapshot>('pr_monitor',args))}catch(e){setFailure(String(e))}
  },[accept]);
  useEffect(()=>{
    if(!isTauri())return;
    const ready=listen<Snapshot>('pr-monitor-changed',event=>accept(event.payload));
    void ready.then(()=>update()).catch(e=>setFailure(String(e)));
    return ()=>{void ready.then(off=>off()).catch(()=>{})};
  },[update,accept]);
  const pulls=useMemo(()=>Object.values(data.sources).flatMap(s=>s.pulls),[data.sources]);
  return {data,pulls,update,error:failure||data.error};
}
type Threads=Record<string,{id:string;title?:string;date?:string}[]>;
type Create=(p:Pull,workspaceId:string,agent:'codex'|'claude'|'pi')=>Promise<void>;
type Monitor=ReturnType<typeof useMonitor>;
export function MonitorCard({monitor}:{monitor:Monitor}){
  if(!isTauri())return null;
  const {data,update,error}=monitor;
  return <article className="plugin-card"><header><GitPullRequest size={18}/><div><strong>我的 PR</strong>
    <span>内置插件 · {data.enabled?'已启用':'已停用'}</span></div>
    <button className="plugin-button" disabled={data.revision<0} onClick={()=>void update({enabled:!data.enabled})}>
      <Power size={13}/>{data.enabled?'停用':'启用'}</button></header>
    <p>只读同步 GitCode 和 GitHub 中由你创建的 PR，关联工作台会话。每 5 分钟刷新，停用后保留本机缓存。</p>
    {error&&<p role="alert">{error}</p>}
  </article>;
}
const date=(value:string|number)=>new Date(value).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false});
const tone=(value:string)=>value==='通过'?'good':['失败','取消'].includes(value)?'bad':value==='进行中'?'busy':'';
function Stats({add,del}:{add:number|null;del:number|null}){
  return <span className="pr-stats"><b>+{add??'–'}</b> <i>−{del??'–'}</i></span>;
}
export function MonitorDialog({monitor,state,initialUrl,onClose,onOpen,onCreate}:{onCreate?:Create;monitor:Monitor;state:WorkbenchState;initialUrl?:string;onClose:()=>void;onOpen:(id:string,message?:string)=>void}){
  const {pulls,data,update,error}=monitor;
  const [threads,setThreads]=useState<Threads>();
  const [finding,setFinding]=useState(false);
  const [lookupError,setLookupError]=useState('');
  async function findThreads(){
    setFinding(true);setLookupError('');
    try{setThreads(await invoke<Threads>('pr_find_threads'))}
    catch(e){setLookupError(String(e))}finally{setFinding(false)}
  }
  const [scope,setScope]=useState(initialUrl?'all':'open');
  const [platform,setPlatform]=useState('');
  const [repo,setRepo]=useState('');
  const [ci,setCi]=useState('');
  const [query,setQuery]=useState('');
  const [url,setUrl]=useState(initialUrl);
  const index=useMemo(()=>sessionIndex(state.sessions),[state.sessions]);
  const sessions=useMemo(()=>new Map(state.sessions.map(s=>[s.id,s])),[state.sessions]);
  const items=useMemo(()=>filtered(pulls,scope,platform,repo,ci,query),[pulls,scope,platform,repo,ci,query]);
  const current=items.find(p=>p.url===url)??items[0];
  useEffect(()=>{document.querySelector('.pr-list [aria-selected=true]')?.scrollIntoView({block:'nearest'})},[current?.url]);
  const tabs=[['open','进行中'],['action','需处理'],['merged','已合入'],['closed','已关闭'],['all','全部']];
  const linked=(p:Pull)=>(data.links[p.url]??[]).filter(id=>sessions.has(id));
  return <Dialog className="pr-monitor" title="我的 PR" onClose={onClose}>
    <div className="pr-tools">
      <label><Search size={15}/><input placeholder="搜索 PR、分支或提交号" aria-label="搜索 PR" value={query} onChange={e=>setQuery(e.target.value)}/></label>
      <select aria-label="平台" value={platform} onChange={e=>{setPlatform(e.target.value);setRepo('')}}><option value="">全部平台</option><option>GitCode</option><option>GitHub</option></select>
      <select aria-label="仓库" value={repo} onChange={e=>setRepo(e.target.value)}><option value="">全部仓库</option>
        {[...new Set(pulls.filter(p=>!platform||p.platform===platform).map(p=>p.repo))].sort().map(r=><option key={r}>{r}</option>)}</select>
      <select aria-label="CI 状态" value={ci} onChange={e=>setCi(e.target.value)}><option value="">全部 CI</option>
        {['失败','进行中','通过','取消','未知'].map(c=><option key={c}>{c}</option>)}</select>
      <button type="button" className="pr-refresh" disabled={data.busy||!data.enabled} onClick={()=>void update({refresh:true})}><RefreshCw size={14}/>{data.busy?'同步中':'刷新'}</button>
    </div>
    {error&&<div role="alert" className="pr-error">{error}</div>}
    {Object.entries(data.sources).map(([name,s])=>s.error&&<div className="pr-error" key={name} role="alert">{name} · {s.error}{s.at?'，当前显示上次同步的缓存':''}</div>)}
    <div className="pr-tabs">{tabs.map(([key,label])=><button key={key} aria-pressed={scope===key} onClick={()=>setScope(key)}>{label} <b>{pulls.filter(p=>key==='all'||(key==='action'?needsAction(p):p.state===key)).length}</b></button>)}</div>
    <div className="pr-split">
      <div className="pr-table"><div className="pr-grid pr-heading"><span>拉取请求</span><span>代码变更</span><span>CI 状态</span><span>合入进展</span></div>
        <div className="pr-list" role="listbox" aria-label="PR 列表">
          {items.map(p=>{
            const count=linked(p).length;
            const mentions=(index.get(sessionKey(p))?.size??0)+(threads?.[p.url]?.length??0);
            return <button key={p.url} role="option" aria-selected={p.url===current?.url} className="pr-grid pr-row" onClick={()=>setUrl(p.url)}>
              <span><strong title={p.title}>{p.title}</strong><small>{p.platform} · {p.repo} #{p.number}{count?' · '+count+' 会话':mentions?' · '+mentions+' 提及':''}</small></span>
              <Stats add={p.additions} del={p.deletions}/>
              <span className="pr-ci" data-tone={p.checks.some(c=>!c.verified)?'':tone(p.ci)}>{ciLabel(p)}</span>
              <span>{progress(p)}</span></button>})}
          {!items.length&&<div className="pr-empty">{data.busy?'正在获取 PR…':'没有符合条件的 PR'}</div>}
        </div>
      </div>
      {current&&<Details threads={threads} finding={finding} lookupError={lookupError} findThreads={findThreads} onCreate={onCreate} key={current.url+'@'+current.head} p={current} state={state} linked={linked(current)} mentions={index.get(sessionKey(current))} onOpen={onOpen}/>}
    </div>
    <div className="pr-footer"><span>{items.length} 条 · 每 5 分钟同步 · * 版本未确认</span>
      {Object.entries(data.sources).map(([name,s])=><span key={name}>{name} · {s.login||'未连接'} {s.at?date(s.at):''}</span>)}</div>
  </Dialog>;
}
interface FileResult {head:string;checks:Check[];files:{name:string;add:number;del:number;patch:string;partial:boolean}[]}
function Details({p,state,linked,mentions,onOpen,onCreate,threads,finding,lookupError,findThreads}:{threads?:Threads;finding:boolean;lookupError:string;findThreads:()=>void;onCreate?:Create;p:Pull;state:WorkbenchState;linked:string[];mentions?:Map<string,string>;onOpen:(id:string,message?:string)=>void}){
  const [workspace,setWorkspace]=useState(state.activeId);
  const [agent,setAgent]=useState<'codex'|'claude'|'pi'>('codex');
  const [files,setFiles]=useState<FileResult>();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [session,setSession]=useState('');
  const [patch,setPatch]=useState('');
  async function run(action:()=>Promise<void>){
    setError('');setBusy(true);
    try{await action()}catch(e){setError(String(e))}finally{setBusy(false)}
  }
  const open=(url:string)=>void run(()=>invoke('open_external_url',{url}));
  const bind=(id:string,link:boolean)=>void run(async()=>{await invoke('pr_link',{url:p.url,session:id,link});setSession('')});
  const name=(id:string)=>state.sessions.find(s=>s.id===id)?.title;
  const checks=p.state!=='open'&&p.platform==='GitCode'&&files?files.checks:p.checks;
  return <aside className="pr-detail" aria-label="PR 详情">
    <div className="pr-between"><small>{p.platform} · {p.repo} #{p.number}</small><button onClick={()=>open(p.url)}>原 PR <ArrowUpRight size={14}/></button></div>
    <h3>{p.title}</h3>
    <small>{p.branch} → {p.base}</small>
    <small>{p.head.slice(0,10)} · 更新于 {date(p.updated)}</small>
    {error&&<div role="alert" className="pr-error">{error}</div>}
    <section><h4>合入进展</h4>
      <p>{[...new Set([progress(p),...(p.state==='open'?[p.progress,...p.gates]:[])])].filter(Boolean).join(' · ')}</p>
      {!!p.labels.length&&<div className="pr-labels">{p.labels.map(label=><span key={label}>{label}</span>)}</div>}
    </section>
    <section><h4>CI 检查 {p.total>checks.length?'（显示 '+checks.length+' / '+p.total+'）':''}</h4>
      {p.warning.map(w=><p key={w} className="pr-error">{w}</p>)}
      {!checks.length&&<small>{p.state!=='open'&&p.platform==='GitCode'&&!files?'加载变更时同步查询历史流水线':'未获取到检查记录'}</small>}
      {checks.map((c,i)=><button className="pr-between pr-check" key={i} disabled={!/^https:\/\//i.test(c.url)} onClick={()=>open(c.url)}>
        <span>{c.name}</span><b data-tone={c.verified?tone(c.status):''}>{c.status}{c.verified?'':' *'}</b></button>)}
    </section>
    <section><div className="pr-between"><h4>代码变更 {p.files!==null?p.files+' 个文件':''}</h4><Stats add={p.additions} del={p.deletions}/></div>
      {!files?<button className="pr-link" disabled={busy} onClick={()=>void run(async()=>setFiles(await invoke<FileResult>('pr_files',{url:p.url})))}>{busy?'正在读取…':'查看文件与差异'}</button>:
        <><small>已读取 {files.files.length} 个文件，最多 100 个。完整差异见原 PR。</small>
        {files.files.map(f=><div key={f.name}><button className="pr-between pr-check" onClick={()=>setPatch(patch===f.name?'':f.name)}><span>{f.name}</span><Stats add={f.add} del={f.del}/></button>
          {patch===f.name&&<pre>{f.patch||'平台未提供补丁，请打开原 PR'}{f.partial?'\n… 已截断':''}</pre>}</div>)}</>}
    </section>
    <section><h4>关联会话 · {linked.length}</h4>
      {linked.map(id=><div className="pr-between" key={id}><button className="pr-link" onClick={()=>onOpen(id)}>{name(id)}</button><button disabled={busy} aria-label="解除关联" onClick={()=>bind(id,false)}><Unlink size={14}/></button></div>)}
      {[...(mentions??[])].filter(([id])=>!linked.includes(id)).map(([id,mid])=><div className="pr-between" key={id}><button onClick={()=>onOpen(id,mid)}>提及 · {name(id)}</button><button className="pr-link" disabled={busy} onClick={()=>bind(id,true)}>关联</button></div>)}
      <div className="pr-between"><select aria-label="选择会话" value={session} onChange={e=>setSession(e.target.value)}>
        <option value="">选择工作区会话</option>
        {state.spaces.map(w=><optgroup label={w.name} key={w.id}>{state.sessions.filter(s=>s.workspaceId===w.id&&!linked.includes(s.id)).map(s=><option key={s.id} value={s.id}>{s.title}</option>)}</optgroup>)}
      </select><button className="pr-link" disabled={!session||busy} onClick={()=>bind(session,true)}>关联</button></div>
      {onCreate&&<details className="pr-create"><summary>新建关联会话</summary>
        <div className="pr-between"><select aria-label="目标工作区" value={workspace} onChange={e=>setWorkspace(e.target.value)}>
          {state.spaces.map(w=><option value={w.id} key={w.id}>{w.name}</option>)}</select>
          <select aria-label="执行器" value={agent} onChange={e=>setAgent(e.target.value as typeof agent)}>
            <option value="codex">Codex</option><option value="claude">Claude Code</option><option value="pi">Pi</option>
          </select></div>
        <button disabled={busy} className="pr-link" onClick={()=>void run(()=>onCreate(p,workspace,agent))}>创建会话并带入草稿</button>
      </details>}
      <div className="pr-threads"><button className="pr-link" title="仅在本机查找消息中的 PR 链接，不保存会话正文" disabled={finding||busy} onClick={findThreads}>
        {finding?'正在查找…':threads?'重新查找本机 Codex 会话':'查找本机 Codex 会话'}</button>
        {lookupError&&<small role="alert">{lookupError}</small>}
        {threads&&<small>{threads[p.url]?.length?'以下会话提及了该 PR，点击在 Codex 中打开。':'本机 Codex 消息中未找到该 PR 链接。'}</small>}
        {threads?.[p.url]?.map(t=><button key={t.id} className="pr-between pr-check" onClick={()=>void run(()=>invoke('pr_open_thread',{id:t.id}))}>
          <span>{t.date} · {t.title||t.id.slice(-8)}</span><ArrowUpRight size={14}/></button>)}
      </div>
    </section>
    <section><h4>近期动态</h4><small>{p.comments??'–'} 条讨论 · {date(p.updated)} 更新</small>
      {state.notices.filter(n=>n.target?.kind==='pull'&&n.target.url===p.url).slice(-10).reverse().map(n=><p key={n.id}>{date(n.at)} · {n.title}</p>)}
    </section>
  </aside>;
}
