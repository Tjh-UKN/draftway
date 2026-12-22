import {useMemo,useRef,useState} from 'react';
import {ArrowRight, ArrowUpRight, BookmarkCheck, CircleAlert, CircleCheck, FilePenLine, History, Search, Square} from 'lucide-react';
import type {WorkbenchState,Workspace} from './core';
import {sections,workContinuity,type Destination,type ResumeRow,type Section} from './continuity';
import {parallelDraftKey, readParallelDraft} from './parallel-draft';
import {loadReading} from './reading-anchor';
import {draftKey} from './session-local-state';
import {Dialog} from './ui';
import './continue-work.css';

const kinds=Object.keys(sections) as Section[];
const icons={attention:CircleAlert, decision:CircleCheck, task:Square, draft:FilePenLine, result:BookmarkCheck};
const date=new Intl.DateTimeFormat('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
function getDraft(id:string) {
  try{return localStorage.getItem(draftKey(id));}catch{return null;}
}

export function ContinueWork({space,state,onGo,onClose}:{
  space:Workspace;state:WorkbenchState;onGo:(target:Destination)=>void;onClose:()=>void;
}) {
  const [kind,setKind]=useState<Section>();
  const [query,setQuery]=useState('');
  const list=useRef<HTMLDivElement>(null);
  const [parallel]=useState(()=>[undefined,...space.nodes.map(n=>n.id)].flatMap(nodeId=>{
    const {draft}=readParallelDraft(parallelDraftKey(space.id,nodeId));
    return draft?[{nodeId,draft}]:[];
  }));
  const {rows,last}=useMemo(()=>workContinuity(state,space,parallel,getDraft,id=>loadReading(id)?.messageId),[state,space,parallel]);
  const term=query.trim().toLowerCase();
  const groups=kinds.filter(k=>!kind||kind===k).map(k=>{
    const matches=term?rows[k].filter(r=>[r.title,r.detail,r.status].some(t=>t?.toLowerCase().includes(term))):rows[k];
    if(!kind&&!term&&k==='draft'&&matches.length>1&&last?.target.kind==='session'){
      const rest=matches.filter(r=>r.target.kind!=='session'||r.target.id!==last.target.id);
      return {k,matches:rest};
    }
    return {k,matches};
  }).filter(g=>g.matches.length);
  function filter(next?:Section) {
    setKind(next);
    list.current?.scrollTo({top:0});
  }
  function row(item:ResumeRow, k?:Section) {
    const Icon=k?icons[k]:History;
    const End=k?ArrowUpRight:ArrowRight;
    const detail=item.detail.slice(0,1200).replace(/\s+/g,' ').trim();
    return <button type="button" key={item.target.kind+':'+item.target.id} className="resume-row" data-kind={k??'last'}
      title={[item.title,detail.slice(0,360),item.status].filter(Boolean).join('\n')} onClick={()=>onGo(item.target)}>
      <Icon size={15}/><span><strong>{item.title}</strong>{detail&&<small>{detail.slice(0,240)}</small>}</span>
      {item.status&&<span className="resume-status">{item.status}</span>}
      {item.at!==undefined&&Number.isFinite(new Date(item.at).valueOf())&&<time>{date.format(item.at)}</time>}
      <End size={14}/>
    </button>;
  }
  function navigate(event:React.KeyboardEvent) {
    if(event.nativeEvent.isComposing)return;
    const items=Array.from(list.current?.querySelectorAll<HTMLButtonElement>('button.resume-row')??[]);
    const i=items.indexOf(event.target as HTMLButtonElement);
    if(!items.length)return;
    if(event.key==='Enter' && event.target instanceof HTMLInputElement){event.preventDefault();items[0].click();}
    if(event.key==='ArrowDown'||event.key==='ArrowUp'){
      event.preventDefault();
      const next=event.key==='ArrowDown'?(i+1)%items.length:(i<1?items.length-1:i-1);
      items[next].focus();
    }
  }
  return <Dialog title="继续工作" className="work-continuity" onClose={onClose}>
    <div className="resume-body" onKeyDown={navigate}>
      <div className="resume-top">
        <strong title={space.name}>{space.name}</strong>
        <label><Search size={14}/><input data-dialog-initial-focus aria-label="搜索工作进度" placeholder="搜索工作进度" value={query}
          onChange={event=>{setQuery(event.target.value);list.current?.scrollTo({top:0});}}/></label>
      </div>
      <nav aria-label="进度分类">
        <button type="button" aria-pressed={!kind} onClick={()=>filter()}>概览</button>
        {kinds.filter(k=>rows[k].length>0).map(k=><button key={k} type="button" aria-pressed={kind===k}
          onClick={()=>filter(k)}>{sections[k]} <span>{rows[k].length}</span></button>)}
      </nav>
      <div ref={list} className="resume-list">
        {!kind&&!term&&last&&<section><h3>上次停在</h3>{row(last)}</section>}
        {groups.map(({k,matches})=>{
          const visible=kind||term?matches:matches.slice(0,2);
          return <section key={k} aria-label={sections[k]}><h3>{sections[k]}
            {matches.length>visible.length&&<button type="button" onClick={()=>filter(k)}>查看全部 {matches.length}<ArrowRight size={12}/></button>}
          </h3>{visible.map(item=>row(item,k))}</section>;
        })}
        {!groups.length&&(term||!last||kind)&&<p role="status">{term?'没有匹配的工作记录。':'当前工作区还没有可继续的事项。'}</p>}
      </div>
    </div>
  </Dialog>;
}
