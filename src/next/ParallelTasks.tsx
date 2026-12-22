import {useEffect, useRef, useState} from 'react';
import {invoke} from '@tauri-apps/api/core';
import {Folder, GitBranch, LoaderCircle, Plus, RefreshCw, X} from 'lucide-react';
import {Dialog} from './ui';
import {useAgentRuntime} from './NativeAgents';
import {agentNames} from './integrations';
import type {MindNode} from './model';
import type {Workspace} from './core';
import type {Assignment} from './session-work';
import {parallelDraftKey, readParallelDraft, saveParallelDraft} from './parallel-draft';
import type {RepoProbe, Isolation} from './worktrees';
import './parallel-worktree.css';

type Worker={id:string;backend:keyof typeof agentNames;brief:string};
type Inspection={key:string;probe:RepoProbe;mode?:Isolation}|{key:string;error:string};

function errorText(error:unknown){
  return error instanceof Error?error.message:String(error);
}

function Baseline({probe,mode,disabled,onSelect,onRefresh}:{
  probe:RepoProbe;mode?:Isolation;disabled:boolean;onSelect:(mode:Isolation)=>void;onRefresh:()=>void;
}){
  const modes:Isolation[]=probe.tracked>0?['head','tracked','shared']:['head','shared'];
  const labels={head:'从当前提交开始',tracked:'继承已跟踪的修改',shared:'共享工作目录'};
  return <section className="parallel-baseline" aria-label="Git 基线">
    <div className="parallel-repo">
      {probe.git?<><GitBranch size={14}/><strong title={probe.root}>{probe.branch||'分离的 HEAD'}</strong>
        <code title={probe.head}>{probe.head.slice(0,8)}</code>
        <span data-dirty={probe.tracked>0||undefined}>已跟踪修改 {probe.tracked}</span>
        <span>未跟踪 {probe.untracked}</span>
      </>:<strong title={probe.root}>{probe.reason||'当前目录未启用 Git'}</strong>}
      <button type="button" className="icon-button" aria-label="刷新仓库状态" title="刷新仓库状态"
        disabled={disabled} onClick={onRefresh}><RefreshCw size={13}/></button>
    </div>
    {probe.git&&<div className="parallel-modes" role="radiogroup" aria-label="选择任务基线" aria-required="true">
      {modes.map(key=><label key={key}>
        <input type="radio" name="task-baseline" value={key} checked={mode===key} disabled={disabled}
          onChange={()=>onSelect(key)}/>{labels[key]}
      </label>)}
    </div>}
    <p>{mode==='shared'?'所有 Agent 共用原目录，修改将直接写入。请分配不同文件，避免相互覆盖。':
      '每个 Agent 使用独立工作树，不复制未跟踪或忽略的文件，不自动修改主线。'}</p>
  </section>;
}

export function ParallelTasks({space,node,onClose,onLaunch}:{
  node?:MindNode;
  space:Workspace;onClose:()=>void;onLaunch:(tasks:Assignment[],send:boolean,mode:Isolation,probe?:RepoProbe)=>Promise<void>;
}){
  const runtime=useAgentRuntime();
  const native=!!runtime;
  const [inspection,setInspection]=useState<Inspection>();
  const [attempt,setAttempt]=useState(0);
  const [preparing,setPreparing]=useState(false);
  const [failure,setFailure]=useState('');
  const locked=useRef(false);
  const key=JSON.stringify([space.id,space.cwd??null,attempt]);
  const current=native&&inspection?.key===key?inspection:undefined;
  const probe=current&&'probe' in current?current.probe:undefined;
  const mode=!native?'shared':current&&'mode' in current?current.mode:undefined;
  useEffect(()=>{
    if(!native)return;
    let stale=false;
    void invoke<RepoProbe>('worktree_probe',{workspaceId:space.id,cwd:space.cwd??null}).then(
      result=>{
        if(!stale)setInspection({key,probe:result,mode:!result.git?'shared':result.tracked>0?undefined:'head'});
      },
      error=>{if(!stale)setInspection({key,error:errorText(error)});},
    );
    return ()=>{stale=true;};
  },[native,space.id,space.cwd,key]);
  function refresh(){
    if(locked.current)return;
    setFailure('');
    setAttempt(value=>value+1);
  }
  const choices=(Object.keys(agentNames) as Worker['backend'][]).filter(key=>!runtime||runtime.backends.some(b=>b.id===key&&b.available));
  const worker=(i:number):Worker=>({id:crypto.randomUUID(),backend:choices[i%choices.length]??'codex',brief:''});
  const draftKey=parallelDraftKey(space.id,node?.id);
  const [form,setForm]=useState(()=>{
    const {draft,temporary}=readParallelDraft(draftKey);
    return {
      common:draft?.common??'',
      workers:draft?.workers.map(({brief,backend}):Worker=>({id:crypto.randomUUID(),brief,backend}))??[worker(0),worker(1)],
      saved:!!draft,temporary,
    };
  });
  const {workers,common}=form;
  const [confirmClear,setConfirmClear]=useState(false);
  const [send,setSend]=useState(false);
  const tasks=workers.map(w=>({backend:w.backend,text:[common.trim(),w.brief.trim()].filter(Boolean).join('\n\n'),label:w.brief.trim()||common.trim()}));
  const invalid=tasks.findIndex(t=>!t.text||t.text.length>20000||!choices.includes(t.backend));
  function update(patch:{workers?:Worker[];common?:string}){
    const next={common,workers,...patch};
    const temporary=!saveParallelDraft(draftKey,next);
    setForm({...next,saved:true,temporary});
    setConfirmClear(false);
  }
  function edit(id:string,patch:Partial<Worker>){
    update({workers:workers.map(w=>w.id===id?{...w,...patch}:w)});
  }
  function discard(){
    if(locked.current)return;
    saveParallelDraft(draftKey,null);
    setForm({common:'',workers:[worker(0),worker(1)],saved:false,temporary:false});
    setConfirmClear(false);
    setSend(false);
    refresh();
  }
  async function launch(){
    if(locked.current||invalid>=0||runtime?.readOnly||!mode)return;
    locked.current=true;
    setPreparing(true);
    setFailure('');
    try{
      await onLaunch(tasks.map(t=>({...t,id:crypto.randomUUID(),runId:crypto.randomUUID()})),native&&send,mode,probe);
      saveParallelDraft(draftKey,null);
    }catch(error){
      setFailure(errorText(error)||'未能创建任务，请重新检查工作目录。');
    }finally{
      locked.current=false;
      setPreparing(false);
    }
  }
  return <Dialog title="并行任务" className="work-review parallel-tasks" onClose={()=>{if(!locked.current)onClose();}}>
    <div className="parallel-location"><Folder size={14}/><strong>{space.name}</strong>
      <span title={space.cwd}>{space.cwd||'默认工作区目录'}</span>
      {form.saved&&<div className="parallel-draft">
        {confirmClear?<><button type="button" className="text-button" disabled={preparing}
          onClick={()=>setConfirmClear(false)}>保留</button>
          <button type="button" className="text-button" disabled={preparing} onClick={discard}>确认清空</button></>:
          <><span>{form.temporary?'仅在当前窗口暂存':'分工已暂存'}</span>
            <button type="button" className="text-button" disabled={preparing} onClick={()=>setConfirmClear(true)}>清空分工</button></>}
      </div>}
    </div>
    {node&&<div className="parallel-origin">
      <span>节点</span><strong title={node.title}>{node.title}</strong>
      {!!node.body.trim()&&<button className="text-button" type="button"
        title={node.body.length+common.length+2>20000?'共同任务限 20000 字，请手动摘录':'把正文加入下方共同任务，可编辑后再发送'}
        disabled={preparing||common.includes(node.body)||node.body.length+common.length+(common?2:0)>20000}
        onClick={()=>update({common:[common,node.body].filter(Boolean).join('\n\n')})}>
        <Plus size={13}/>{common.includes(node.body)?'已加入正文':'带入节点正文'}</button>}
    </div>}
    {native&&(!current?<p className="parallel-loading" role="status"><LoaderCircle size={14} className="spinning"/>正在检查工作目录…</p>:
      'error' in current?<div className="parallel-probe-failure">
        <p role="alert">检查工作目录失败。{current.error}</p>
        <button type="button" className="text-button" onClick={refresh}>重新检查</button>
      </div>:<Baseline probe={current.probe} mode={mode} disabled={preparing} onRefresh={refresh}
        onSelect={value=>{setFailure('');setInspection({...current,mode:value});}}/>)}
    <textarea data-dialog-initial-focus aria-label="共同任务" disabled={preparing} rows={4} value={common} maxLength={20000}
      onChange={e=>update({common:e.target.value})} placeholder="所有 Agent 都会收到的任务和约束"/>
    <div className="parallel-list">{workers.map((w,i)=><div key={w.id}>
      <span>{i+1}</span>
      <select disabled={preparing} aria-label={'执行器 '+(i+1)} value={w.backend} onChange={e=>edit(w.id,{backend:e.target.value as Worker['backend']})}>
        {!choices.includes(w.backend)&&<option disabled value={w.backend}>{agentNames[w.backend]} · 不可用</option>}
        {choices.map(key=><option key={key} value={key}>{agentNames[key]}</option>)}
      </select>
      <input disabled={preparing} aria-label={'独立指令 '+(i+1)} maxLength={20000} value={w.brief} onChange={e=>edit(w.id,{brief:e.target.value})}
        placeholder={['补充指令，例如「分析根因」','补充指令，例如「独立复核证据」'][i]??'补充指令（可选）'}/>
      <button className="icon-button" aria-label={'移除执行器 '+(i+1)} disabled={preparing||workers.length<=2}
        onClick={()=>update({workers:workers.filter(other=>other.id!==w.id)})}><X size={14}/></button>
    </div>)}</div>
    <div className="review-controls">
      <button className="text-button" disabled={preparing||workers.length>=10} onClick={()=>update({workers:[...workers,worker(workers.length)]})}><Plus size={14}/>添加 Agent</button>
      <span>{workers.length} / 10</span>
      {runtime&&<label><input type="checkbox" checked={send} disabled={preparing} onChange={e=>setSend(e.target.checked)}/>创建后立即发送</label>}
    </div>
    {failure&&<p role="alert">{failure}</p>}
    <footer aria-busy={preparing}><span role="status">{preparing?'正在准备任务…':probe?.git&&!mode?'检测到未提交的修改，请先选择任务基线。':
      !choices.length?'未检测到可用执行器。':invalid>=0&&tasks[invalid].text.length>20000?'第 '+(invalid+1)+' 条超过 20000 字符':
      invalid>=0&&!choices.includes(tasks[invalid].backend)?'第 '+(invalid+1)+' 个执行器不可用，请重新选择。':
      send?'将调用所选执行器，可能产生费用。':runtime?'创建后逐个检查、发送。':'模拟模式，仅创建草稿。'}</span>
      <button type="button" className="outline-button" disabled={preparing} onClick={()=>{if(!locked.current)onClose();}}>取消</button>
      <button type="button" className="primary-button" disabled={preparing||!mode||invalid>=0||!!runtime?.readOnly}
        onClick={()=>void launch()}>
        {preparing?<><LoaderCircle size={14} className="spinning"/>准备中</>:send?'并行发送':'创建草稿'} × {tasks.length}</button>
    </footer>
  </Dialog>;
}
