import {useEffect, useMemo, useRef, useState} from 'react';
import {ArrowUpRight, Check, ChevronRight, FileText, Plus, Quote, Search, Trash2} from 'lucide-react';
import {agentNames} from './integrations';
import {useAgentRuntime} from './NativeAgents';
import {referenceCandidates, referenceDraft, type ResultReference} from './references';
import type {AgentSession, WorkbenchState, Workspace} from './core';
import type {MindNode} from './model';
import {Dialog} from './ui';
import './node-references.css';

type Backend = NonNullable<AgentSession['agentId']>;
interface Props {
  state: WorkbenchState;
  space: Workspace;
  node: MindNode;
  readOnly: boolean;
  onAdd: (workspaceId:string, nodeId:string, excerpt?:string)=>void;
  onRemove: (id:string)=>void;
  onSource: (workspaceId:string, nodeId:string)=>void;
  onDraft: (id:string, backend:Backend)=>void;
}

const entryLabel='引用其他工作区的产物';
const errorText=(error:unknown)=>error instanceof Error?error.message:String(error);

function draftIssue(input:Parameters<typeof referenceDraft>[0]) {
  try {referenceDraft(input);return '';}
  catch(error){return errorText(error);}
}

function sourceInfo(state:WorkbenchState, item:ResultReference) {
  const space=state.spaces.find(w=>w.id===item.workspaceId);
  const node=space?.nodes.find(n=>n.id===item.nodeId);
  const changed=node && (node.title!==item.title || space?.name!==item.workspaceName ||
    (item.excerpt ? !node.body.includes(item.body) : node.body!==item.body));
  return {node,status:!node?'来源已移除':changed?'来源已更新':''};
}

// A textarea normalizes CRLF to LF. Preserve the original line endings in the saved excerpt.
export function referenceSelection(body:string,start:number,end:number) {
  if (start===end) return;
  if (!body.includes('\r\n')) return body.slice(start,end);
  let from=start, to=end;
  for(let at=body.indexOf('\r\n');at!==-1&&at<to;at=body.indexOf('\r\n',at+2)) {
    if (at<from) from++;
    to++;
  }
  return body.slice(from,to);
}

type Candidate = {space:Workspace;node:MindNode};
const keyOf=({space,node}:Candidate)=>JSON.stringify([space.id,node.id]);

function Preview({candidate,node,readOnly,onAdd,onClose}:Pick<Props,'node'|'readOnly'|'onAdd'>&{
  candidate:Candidate; onClose:()=>void;
}) {
  const {node:source,space}=candidate;
  const [error,setError]=useState('');
  const preview=useRef<HTMLTextAreaElement>(null);
  const [selection,setSelection]=useState<{body:string; excerpt?:string}>();
  const excerpt=selection?.body===source.body?selection.excerpt:undefined;
  const content=excerpt??source.body;
  const duplicate=node.references?.some(item=>item.workspaceId===space.id&&item.nodeId===source.id&&item.body===content);
  const overLimit=useMemo(()=>new TextEncoder().encode(content).length>1_000_000,[content]);
  const issue=draftIssue({workspaceName:space.name,title:source.title,body:content,excerpt:!!excerpt});
  useEffect(()=>{
    const field=preview.current!;
    function updateSelection() {
      const excerpt=referenceSelection(source.body,field.selectionStart,field.selectionEnd);
      setSelection({body:source.body,excerpt:excerpt===source.body?undefined:excerpt});
      setError('');
    }
    field.addEventListener('select',updateSelection);
    field.addEventListener('selectionchange',updateSelection);
    return ()=>{
      field.removeEventListener('select',updateSelection);
      field.removeEventListener('selectionchange',updateSelection);
    };
  },[source.body]);
  function add() {
    try {
      onAdd(space.id,source.id,excerpt);
      onClose();
    } catch (cause) {setError(errorText(cause));}
  }
  return <section className="ref-preview">
    <span title={space.name}>{space.name} · {source.kind==='document'?'文档':'产物'}</span>
    <h3 title={source.title}>{source.title}</h3>
    <textarea ref={preview} aria-label="引用预览" readOnly value={source.body}/>
    <div className="ref-helper" role="status">
      {overLimit?'内容超过 1 MB，请选取较短的片段。':duplicate?'已引用这段内容，可在上方另选片段。':
        issue?'可保存此快照。若要加入会话草稿，请选取较短的片段。':
        excerpt!==undefined?'将保存选中的片段。':'默认引用全文，可在正文中拖选片段。'}
    </div>
    {error&&<p role="alert">{error}</p>}
    <div className="ref-actions">
      <span title={node.title}>加入「{node.title}」</span>
      <button type="button" className="primary-button" disabled={readOnly||overLimit||duplicate||!content.trim()}
        onMouseDown={event=>event.preventDefault()} onClick={add}>
        <Plus size={14}/>{excerpt!==undefined?'引用选段':'加入引用'}
      </button>
    </div>
  </section>;
}

function ReferencePicker({state,space,onClose,...props}:Props & {onClose:()=>void}) {
  const [query,setQuery]=useState('');
  const [scope,setScope]=useState('');
  const [selected,setSelected]=useState('');
  const list=useRef<HTMLDivElement>(null);
  const candidates=useMemo(()=>referenceCandidates(state,space.id),[state.spaces,space.id]);
  const workspaces=useMemo(()=>Array.from(new Map(candidates.map(({space:w})=>[w.id,w])).values()),[candidates]);
  const matches=useMemo(()=>{
    const term=query.trim().toLowerCase();
    return candidates.filter(({space:w,node})=>(!scope||w.id===scope)&&(!term||
      w.name.toLowerCase().includes(term)||node.title.toLowerCase().includes(term)||node.body.toLowerCase().includes(term)));
  },[candidates,query,scope]);
  const index=Math.max(0,matches.findIndex(item=>keyOf(item)===selected));
  const active=matches[index];
  function reset() {
    setSelected('');
    list.current?.scrollTo(0,0);
  }
  return <Dialog title={entryLabel} className="ref-dialog ref-picker" onClose={onClose}>
    <div className="ref-filter">
      <label><Search size={15}/>
        <input type="search" aria-label="搜索工作区、标题或正文" placeholder="搜索工作区、标题或正文"
          value={query} data-dialog-initial-focus onChange={event=>{setQuery(event.target.value);reset();}}
          onKeyDown={event=>{
            if (!active||event.nativeEvent.isComposing) return;
            if (event.key==='Enter') {
              event.currentTarget.closest('dialog')?.querySelector('textarea')?.focus();
              return;
            }
            if(event.key!=='ArrowUp'&&event.key!=='ArrowDown')return;
            event.preventDefault();
            const next=Math.min(matches.length-1,Math.max(0,index+(event.key==='ArrowDown'?1:-1)));
            setSelected(keyOf(matches[next]));
            list.current?.children[next]?.scrollIntoView({block:'nearest'});
          }}/>
      </label>
      <select aria-label="来源工作区" value={scope} onChange={event=>{setScope(event.target.value);reset();}}>
        <option value="">全部工作区</option>
        {workspaces.map(w=><option key={w.id} value={w.id}>{w.name}</option>)}
      </select>
    </div>
    <div className="ref-columns">
      <div ref={list} className="ref-matches" role="group" aria-label="可引用的产物与文档">
        {matches.map((item,i)=><button type="button" key={keyOf(item)} aria-label={'预览 '+item.node.title}
          title={item.space.name+' · '+item.node.title} aria-pressed={i===index} onClick={()=>setSelected(keyOf(item))}>
          {item.node.kind==='document'?<FileText size={15}/>:<Quote size={15}/>}
          <span><strong>{item.node.title}</strong><small>{item.space.name}</small></span>
          {i===index&&<Check size={14}/>}
        </button>)}
      </div>
      {active?<Preview key={keyOf(active)} candidate={active} {...props} onClose={onClose}/>:
        <div className="ref-empty" role="status">{candidates.length?'没有匹配内容，试试其他关键词或工作区。':
          '其他工作区还没有可引用的产物或文档。可先在会话中保留一条回复。'}</div>}
    </div>
  </Dialog>;
}

function ReferenceSnapshot({item,state,onClose,onSource,onDraft,onRemove,readOnly}:Props&{
  item:ResultReference; onClose:()=>void;
}) {
  const runtime=useAgentRuntime();
  const choices=(Object.keys(agentNames) as Backend[]).filter(key=>!runtime||runtime.backends.some(b=>b.id===key&&b.available));
  const [choice,setChoice]=useState<Backend>();
  const backend=choice&&choices.includes(choice)?choice:choices[0];
  const [removing,setRemoving]=useState(false);
  const [error,setError]=useState('');
  const source=sourceInfo(state,item);
  const issue=draftIssue(item);
  function run(action:()=>void) {
    try {action();onClose();}
    catch(cause){setError(errorText(cause));}
  }
  return <Dialog title="引用快照" className="ref-dialog ref-snapshot" onClose={onClose}>
    <div className="ref-source">
      <span title={item.workspaceName}>{item.workspaceName} · {item.excerpt?'选段':'全文'} · {new Date(item.at).toLocaleString()}</span>
      {source.status&&<small>{source.status}</small>}
      {source.node&&<button type="button" className="text-button" onClick={()=>run(()=>onSource(item.workspaceId,item.nodeId))}>
        查看来源<ArrowUpRight size={13}/>
      </button>}
    </div>
    <h3 title={item.title}>{item.title}</h3>
    <textarea data-dialog-initial-focus aria-label="快照正文" readOnly value={item.body}/>
    {error&&<p role="alert">{error}</p>}
    {!readOnly&&(removing?<div className="ref-actions">
      <span>只移除此节点的引用快照。</span>
      <button className="text-button" type="button" onClick={()=>{setError('');setRemoving(false);}}>取消</button>
      <button type="button" className="outline-button ref-delete" onClick={()=>run(()=>onRemove(item.id))}>确认移除</button>
    </div>:<>
      <div className="ref-helper">{issue||(!backend?'当前没有可用的执行器。':'仅将此快照加入新会话草稿，由你确认后发送。')}</div>
      <div className="ref-actions">
        <button className="text-button ref-delete" type="button" onClick={()=>{setError('');setRemoving(true);}}>
          <Trash2 size={13}/>移除引用
        </button>
        <select aria-label="草稿执行器" disabled={!backend} value={backend??''} onChange={event=>setChoice(event.target.value as Backend)}>
          {!backend&&<option value="">暂不可用</option>}
          {choices.map(key=><option key={key} value={key}>{agentNames[key]}</option>)}
        </select>
        <button type="button" className="primary-button" disabled={!!issue||!backend||runtime?.readOnly}
          onClick={()=>run(()=>onDraft(item.id,backend))}>引用到新草稿</button>
      </div>
    </>)}
  </Dialog>;
}

export function NodeReferences(props:Props) {
  const {node,state,readOnly}=props;
  const [view,setView]=useState<{id?:string}>();
  const items=node.references??[];
  const current=items.find(item=>item.id===view?.id);
  const close=()=>setView(undefined);
  if(readOnly&&!items.length)return null;
  return <>
    <section className="node-detail-section node-references" aria-label="跨工作区引用">
      <div className="detail-section-heading">
        {items.length>0&&<h3>跨工作区引用<span className="detail-count">{items.length}</span></h3>}
        {!readOnly&&<button type="button" className="text-button" aria-label={entryLabel} title={entryLabel} onClick={()=>setView({})}>
          {items.length?<><Plus size={13}/>添加</>:<><Quote size={13}/>{entryLabel}</>}
        </button>}
      </div>
      {!!items.length&&<div className="node-material-list">{items.map(item=>{
        const {status}=sourceInfo(state,item);
        return <button type="button" key={item.id} className="ref-link" aria-label={'查看引用 '+item.title}
          title={item.title+' · '+item.workspaceName} onClick={()=>setView({id:item.id})}>
          <Quote size={13}/>
          <span><strong>{item.title}</strong>
            <small>{item.workspaceName}{item.excerpt?' · 选段 · '+item.body.slice(0,40):''}</small>
          </span>
          {status&&<small>{status}</small>}<ChevronRight size={13}/>
        </button>;
      })}</div>}
    </section>
    {view&&!view.id&&<ReferencePicker {...props} onClose={close}/>}
    {current&&<ReferenceSnapshot key={current.id} {...props} item={current} onClose={close}/>}
  </>;
}
