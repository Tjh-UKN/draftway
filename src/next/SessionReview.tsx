import {useMemo, useState} from 'react';
import {ArrowUpRight, Check, Columns2, FileText, Globe, Plus, Search, TextQuote} from 'lucide-react';
import {invoke, isTauri} from '@tauri-apps/api/core';
import {latestRun, sessionNodeIds, type AgentSession, type Message, type WorkbenchState} from './core';
import {useAgentRuntime} from './NativeAgents';
import {Dialog} from './ui';
import {agentNames} from './integrations';
import {answerSnapshot, branchDraft, collectOutputs, type Output} from './session-work';
import {materialTargetKey, nodeMaterialLimit, parseMaterialTarget, type NodeMaterial} from './material-target';
import {addNodeOutput} from './session-materials';
import {snapshotOrigin} from './NodeMaterials';
import type {DockTab} from './docking';
import {isHtmlReport} from './local-report';
import {localPath} from '../local-paths';
import {boundedText} from './text';

type Agent=NonNullable<AgentSession['agentId']>;
export type Branch={backend:Agent; draft:string; title:string; side:boolean};
export function BranchDialog({session,messages,id,onCreate,onClose}:{
  session:AgentSession;messages:Message[];id:string;onCreate:(branch:Branch)=>void;onClose:()=>void;
}){
  const runtime=useAgentRuntime();
  const enabled=(id:string)=>!runtime||runtime.backends.some(b=>b.id===id&&b.available);
  const [backend,setBackend]=useState<Agent>(session.agentId??'codex');
  const [side,setSide]=useState(true);
  const [history,setHistory]=useState(false);
  const [drafts,setDrafts]=useState(()=>[branchDraft(messages,id,false),'']);
  const draft=drafts[Number(history)];
  const [initialized,setInitialized]=useState(false);
  return <Dialog className="work-review branch-dialog" title="从这里新建分支" onClose={onClose}>
    <p>创建独立会话，只复制下方文字到草稿。原会话、附件和执行权限保持独立，分支共用工作目录。</p>
    <div className="review-controls">
      <select aria-label="分支执行器" value={backend} onChange={e=>setBackend(e.target.value as Agent)}>
        {Object.entries(agentNames).map(([id,label])=><option key={id} value={id} disabled={!enabled(id)}>{label}{enabled(id)?'':' · 不可用'}</option>)}
      </select>
      <label><input type="checkbox" checked={history} onChange={e=>{
        if(e.target.checked&&!initialized){setDrafts([drafts[0],branchDraft(messages,id,true)]);setInitialized(true);}
        setHistory(e.target.checked);
      }}/>包含之前的对话</label>
      <label><input type="checkbox" checked={side} onChange={e=>setSide(e.target.checked)}/>并排打开</label>
    </div>
    <textarea aria-label="分支草稿" data-dialog-initial-focus value={draft} onChange={e=>setDrafts(history?[drafts[0],e.target.value]:[e.target.value,drafts[1]])}/>
    <footer><span role="status">{draft.length>20000?'请精简至 20000 字符以内':draft.length+' / 20000'}</span>
      <button type="button" className="outline-button" onClick={onClose}>取消</button>
      <button type="button" className="primary-button" disabled={!enabled(backend)||draft.length>20000||!draft.trim()}
        onClick={()=>onCreate({backend,draft,side,title:boundedText('分支 · '+session.title,60)})}>创建草稿</button>
    </footer>
  </Dialog>;
}

type Mode='outputs'|'context'|'compare';
const labels={outputs:'文件与链接',context:'会话上下文',compare:'对比会话'};
export interface ReviewActions {
  onSave:(nodeId:string,update:(materials:NodeMaterial[])=>NodeMaterial[])=>void;
  onBeside:(tab:DockTab)=>void;
}
export function SessionReview({session,state,onSave,onBeside,onJump,onInsert,onClose,readOnly}:ReviewActions&{
  session:AgentSession;state:WorkbenchState;onJump:(id:string)=>void;onInsert?:(text:string)=>void;onClose:()=>void;readOnly:boolean;
}){
  const [mode,setMode]=useState<Mode>('outputs');
  const [query,setQuery]=useState('');
  const [error,setError]=useState('');
  const space=state.spaces.find(s=>s.id===session.workspaceId)!;
  const [target,setTarget]=useState(()=>sessionNodeIds(session).find(id=>space.nodes.some(n=>n.id===id))??space.nodes.find(n=>!n.parentId)?.id);
  const node=space.nodes.find(n=>n.id===target);
  const [selection,setSelection]=useState('');
  const [busy,setBusy]=useState(false);
  const outputs=useMemo(()=>collectOutputs(session.messages,session.cwd??space.cwd),[session.messages,session.cwd,space.cwd]);
  const snapshots=useMemo(()=>{
    const rows=new Map<string,{material:NodeMaterial;nodeId:string;runId:string;relative:string}>();
    for(const owner of space.nodes)for(const material of owner.materials??[]){
      const origin=snapshotOrigin(material.target,space.id);
      if(origin?.sessionId===session.id)rows.set(materialTargetKey(material.target),{material,nodeId:owner.id,...origin});
    }
    return [...rows.values()].reverse();
  },[session.id,space.id,space.nodes]);
  const stored=node?.materials??[];
  const keys=new Map(stored.map(m=>[materialTargetKey(m.target),m]));
  const term=query.trim().toLowerCase();
  const matches=(s:string)=>s.toLowerCase().includes(term);
  const found=outputs.filter(o=>matches(o.title+' '+o.target));
  const archives=snapshots.filter(s=>matches(s.material.title+' '+s.relative));
  const materials=stored.filter(m=>matches(m.title+' '+m.target)&&snapshotOrigin(m.target,space.id)?.sessionId!==session.id);
  const run=latestRun(state,session.id);
  const peers=state.sessions.filter(s=>s.id!==session.id&&s.workspaceId===space.id);
  const peer=peers.find(s=>s.id===selection);
  const left=answerSnapshot(session),right=peer&&answerSnapshot(peer);
  const canDiff=left&&right&&left.text.length<=262144&&right.text.length<=262144;
  function beside(tab:DockTab){onClose();onBeside(tab);}
  async function save(output:Output){
    if(!node||busy)return;
    setBusy(true);setError('');
    try{
      if(output.kind==='file'&&(!isTauri()||!(await invoke<string[]>('available_session_materials',{id:session.id,paths:[output.target]})).includes(output.target)))
        throw new Error('文件不存在或不在当前会话可读取的目录内。');
      const id=crypto.randomUUID();
      onSave(node.id,items=>addNodeOutput(items,output,id));
    }catch(e){setError(String(e));}finally{setBusy(false);}
  }
  function open(target:string,title:string,material?:NodeMaterial,owner=node?.id){
    const parsed=parseMaterialTarget(target);
    const id=crypto.randomUUID();
    if(parsed.kind==='web')return beside({kind:'browser',id,title,url:parsed.target});
    const path=localPath(target);
    if(path&&isHtmlReport(path)){
      const existing=space.dock.tabs.find(t=>t.kind==='browser'&&t.localFile?.path.toLowerCase()===path.toLowerCase());
      return beside(existing??{kind:'browser',id,title,url:'',localFile:{path,workspaceId:space.id}});
    }
    if(material&&owner)return beside({id:'material:'+owner+':'+material.id,kind:'material',nodeId:owner,materialId:material.id,title});
    if(!isTauri()){setError('请在桌面版中打开本机文件。');return;}
    void invoke('open_session_path',{id:session.id,path:target}).then(onClose,e=>setError(String(e)));
  }
  function insert(value:string){onClose();requestAnimationFrame(()=>onInsert?.(value));}
  return <Dialog className="work-review" title="会话审查" onClose={onClose}>
    <div className="review-modes">{(Object.keys(labels) as Mode[]).map(key=><button key={key} aria-pressed={mode===key}
      onClick={()=>{setError('');setMode(key);setQuery('');}}>{labels[key]}{key==='outputs'&&outputs.length?' · '+outputs.length:''}</button>)}</div>
    {error&&<p role="alert" className="agent-error">{error}</p>}
    {mode==='outputs'&&<>
      <div className="review-controls"><label className="review-query"><Search size={14}/><input aria-label="搜索文件与链接" value={query} placeholder="搜索文件与链接" onChange={e=>setQuery(e.target.value)}/></label>
        <select aria-label="保留到节点" value={target??''} onChange={e=>setTarget(e.target.value)}>{space.nodes.map(n=><option value={n.id} key={n.id}>节点 · {n.title}</option>)}</select></div>
      <div className="review-items">
        {!!archives.length&&<h3>本会话快照 · 清理工作树后仍可查看</h3>}
        {archives.map(({material,nodeId,runId,relative})=>{
          const saved=keys.get(materialTargetKey(material.target));
          const prompt=session.messages.find(m=>m.id===runId+'-user');
          return <div key={material.target} className="review-item">
            <FileText size={16}/><div>
              <button className="review-link" title={material.target} onClick={()=>open(material.target,material.title,material,nodeId)}>{material.title}</button>
              <small title={material.target}>{relative}</small>
              {prompt&&<button className="review-source" title={prompt.text.slice(0,110)} onClick={()=>onJump(prompt.id)}>查看来源 · {new Date(prompt.at).toLocaleString()}</button>}
            </div>
            <button className="icon-button" title="将快照路径加入草稿" aria-label="引用快照" disabled={!onInsert} onClick={()=>insert(material.target)}><TextQuote size={15}/></button>
            <button className="review-save" disabled={readOnly||!node||saved?.output||(!saved&&stored.length>=nodeMaterialLimit)}
              onClick={()=>{
                if(!node)return;
                const id=crypto.randomUUID();
                onSave(node.id,items=>addNodeOutput(items,material,id));
              }}>{saved?.output?<Check size={13}/>:<Plus size={13}/>}{saved?.output?'已保留':'保留快照'}</button>
          </div>;
        })}
        <h3>回复中提及 · {found.length}</h3>
        {session.worktree&&<p>{session.worktree.removed?'工作树已移除，原件可能不可用。':'保留原件只会关联工作树路径。长期留存请优先选择快照。'}</p>}
        {!found.length&&<p>回复中没有匹配的文件或链接。</p>}
        {found.map(output=>{
          const saved=keys.get(output.key);
          const full=!saved&&stored.length>=nodeMaterialLimit;
          const Icon=output.kind==='web'?Globe:FileText;
          const latest=output.origins.at(-1)!;
          return <div className="review-item" key={output.key}>
            <Icon size={16}/><div><button className="review-link" title={output.target} onClick={()=>open(output.target,output.title,saved)}>{output.title}</button>
              <small title={output.target}>{output.target}</small>
              {output.origins.length===1?<button className="review-source" title={latest.prompt} onClick={()=>onJump(latest.messageId)}>查看第 {latest.turn} 轮原文</button>:
                <details><summary>{output.origins.length} 处引用</summary>{[...output.origins].reverse().map(item=><button className="review-source" key={item.messageId}
                  onClick={()=>onJump(item.messageId)}>第 {item.turn} 轮 · {item.prompt}</button>)}</details>}
            </div>
            <button className="icon-button" title="将路径或链接加入草稿" aria-label="加入草稿" disabled={!onInsert} onClick={()=>insert(output.target)}><TextQuote size={15}/></button>
            <button className="review-save" disabled={readOnly||busy||!node||full||saved?.output} title={full?'节点素材数量已达上限':node?.title}
              onClick={()=>void save(output)}>{saved?.output?<Check size={13}/>:<Plus size={13}/>}{saved?.output?'已保留':'保留'}</button>
          </div>;
        })}
        {(!!materials.length||!archives.length)&&<h3>节点素材 · {node?.title}</h3>}
        {!materials.length&&!archives.length&&<p>{term?'没有匹配的节点素材。':'当前节点还没有素材。'}</p>}
        {materials.map(m=><div key={m.id} className="review-item"><FileText size={15}/>
          <div><button className="review-link" onClick={()=>open(m.target,m.title,m)}>{m.title}</button><small title={m.target}>{m.target}</small></div>
          <button className="icon-button" title="将路径或链接加入草稿" aria-label="引用节点素材" disabled={!onInsert} onClick={()=>insert(m.target)}><TextQuote size={15}/></button>
          <button className="icon-button" title="并排打开" aria-label="并排打开" onClick={()=>open(m.target,m.title,m)}><ArrowUpRight size={15}/></button></div>)}
      </div>
    </>}
    {mode==='context'&&<div className="review-items">
      <h3>工作目录</h3><p>{session.cwd??space.cwd??'默认工作区目录'}</p>
      <h3>关联节点</h3><p>{space.nodes.filter(n=>sessionNodeIds(session).includes(n.id)).map(n=>n.title).join('、')||'无关联节点'}</p>
      <h3>当前草稿附件</h3>{session.draftFiles?.length?session.draftFiles.map(f=><p key={f.kind+f.path}>{f.name} · {f.path}</p>):<p>未添加附件</p>}
      <h3>最近一次执行记录的附加上下文</h3><pre>{run?.context||'执行器未返回附加上下文记录。'}</pre>
      <h3>已发送的附件与引用</h3>
      {session.messages.some(m=>m.files?.length)?session.messages.flatMap(m=>m.files?.map(f=><button className="review-source" key={m.id+f.path} title={f.path} onClick={()=>onJump(m.id)}>{f.kind==='reference'?'引用':'附件'} · {f.name} · {f.path}</button>)??[]):<p>无附件记录</p>}
    </div>}
    {mode==='compare'&&<>
      <div className="review-items"><h3>选择同工作区会话</h3>
        {!peers.length&&<p>还没有其他会话。在消息下方选择「从这里新建分支」即可并行尝试另一个方案。</p>}
        {peers.map(s=><button key={s.id} aria-pressed={selection===s.id} className="compare-option" onClick={()=>setSelection(s.id)}>
          <span>{agentNames[s.agentId??'codex']} · {s.title}</span><small>{s.messages.at(-1)?.text.slice(0,120)||'暂无文字'}</small></button>)}
      </div>
      <footer><span>差异视图将保存两条最新文字回复的快照。</span>
        <button className="outline-button" title={!canDiff?'需两条不超过 262144 字符的回复':undefined} disabled={!canDiff||readOnly}
          onClick={()=>left&&right&&beside({kind:'review',id:crypto.randomUUID(),title:'回复差异',files:[left,right]})}>查看差异</button>
        <button className="primary-button" disabled={!peer} onClick={()=>peer&&beside({kind:'session',id:peer.id,sessionId:peer.id,title:peer.title})}><Columns2 size={14}/>并排阅读</button></footer>
    </>}
  </Dialog>;
}
