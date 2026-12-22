import {useMemo, useState} from 'react';
import {ArrowUpRight, Check, ChevronRight, History, Pencil, Plus, RotateCcw} from 'lucide-react';
import {decisionReasonLimit, decisionTextLimit, isDecisionEvidence, type Decision, type DecisionRequest} from './decisions';
import type {Workspace} from './core';
import {sameEvidence, type MindNode} from './model';
import {Dialog} from './ui';
import './node-decisions.css';

type Props = {
  node: MindNode;
  space: Workspace;
  readOnly: boolean;
  onRecord: (request: DecisionRequest) => void;
  onNode: (id: string) => void;
};
type Panel = {mode:'history';id:string} | {mode:'edit';restore?:string};
type EvidenceOption = NonNullable<Decision['evidence']> & {key:string};

function evidenceGroups(space: Workspace, node: MindNode) {
  const related:EvidenceOption[]=[], other:EvidenceOption[]=[];
  for (const item of space.nodes) {
    if (!isDecisionEvidence(item)) continue;
    const option={key:item.id,nodeId:item.id,title:item.title,body:item.body};
    if (item.id===node.id) related.unshift(option);
    else if (item.parentId===node.id || item.id===node.parentId) related.push(option);
    else other.push(option);
  }
  const localIds=new Set(space.nodes.map(item=>item.id));
  const references:EvidenceOption[]=(node.references??[]).map(({id,nodeId,workspaceId,workspaceName,title,body,excerpt})=>{
    let key='reference:'+id;
    while(localIds.has(key)) key='@'+key;
    return {key,referenceId:id,nodeId,workspaceId,workspaceName,title,body,excerpt};
  });
  return [{label:'直接关联', items:related}, {label:'已引用的跨区快照',items:references},
    {label:'工作区内其他节点', items:other}].filter(group=>group.items.length);
}

function DecisionForm({node,space,readOnly,onRecord,restore,onCancel,onClose}:Props & {
  restore?:string; onCancel:()=>void; onClose:()=>void;
}) {
  const versions=node.decisions??[];
  const [base]=useState(versions.at(-1));
  const from=versions.find(item=>item.id===restore);
  const [text,setText]=useState(base?.text??'');
  const [reason,setReason]=useState('');
  const [error,setError]=useState('');
  const groups=useMemo(()=>evidenceGroups(space,node),[space.nodes,node]);
  const options=groups.flatMap(group=>group.items);
  const [evidence,setEvidence]=useState(()=>options.find(item=>sameEvidence(item,base?.evidence)));
  const selected=evidence && options.find(item=>item.key===evidence.key);
  const stale=versions.at(-1)?.id!==base?.id || (restore && !from);
  const changed=!restore && !sameEvidence(evidence,selected);
  const issue=stale?'判断已更新，请关闭后重新打开。':changed?'证据已变化，请重新选择。':error;
  const save=()=>{
    if (readOnly || stale || changed || !reason.trim() || (!from && !text.trim())) return;
    try {
      onRecord({
        id:crypto.randomUUID(),at:Date.now(),reason,
        ...(from ? {fromId:from.id,text:''} : evidence?.referenceId
          ? {text,referenceId:evidence.referenceId} : {text,evidenceId:evidence?.nodeId}),
      });
      onClose();
    } catch (cause) {
      setError(cause instanceof Error?cause.message:String(cause));
    }
  };
  return <Dialog title={restore?'恢复判断':base?'修订判断':'记录判断'} className="decision-editor" onClose={onCancel}>
    <form onSubmit={event=>{event.preventDefault();save();}} onChange={()=>setError('')}
      onKeyDown={event=>{
        if(event.key==='Enter'&&(event.ctrlKey||event.metaKey)&&!event.nativeEvent.isComposing){
          event.preventDefault();save();
        }
      }}>
      <div className="decision-subject" title={node.title}>{node.title} · 第 {versions.length+1} 版</div>
      <div className="decision-fields">
        {from?<div className="decision-original">
          <strong>沿用第 {versions.indexOf(from)+1} 版的判断{from.evidence?'和当时的证据快照':''}</strong>
          <p>{from.text}</p>
          {from.evidence&&<small>{from.evidence.title}</small>}
        </div>:<label>判断内容
          <textarea data-dialog-initial-focus aria-label="判断内容" rows={3} required value={text}
            placeholder="当前得出的结论或决定" maxLength={decisionTextLimit} onChange={event=>setText(event.target.value)}/>
        </label>}
        <label>判断依据
          <textarea data-dialog-initial-focus={from?true:undefined} aria-label="判断依据" rows={3} required value={reason}
            placeholder={from?'为什么恢复这个判断？':base?'哪些新证据改变了判断？':'哪些事实支持这个判断？'}
            maxLength={decisionReasonLimit} onChange={event=>setReason(event.target.value)}/>
        </label>
        {!from&&<label>证据节点（可选）
          <select aria-label="证据节点" value={changed?'':evidence?.key??''}
            onChange={event=>setEvidence(options.find(item=>item.key===event.target.value))}>
            <option value="">不附加快照</option>
            {groups.map(group=><optgroup key={group.label} label={group.label}>
              {group.items.map(item=><option key={item.key} value={item.key}>
                {item.workspaceName?item.workspaceName+' · ':item.nodeId===node.id?'本节点 · ':''}{item.title}{item.excerpt?'（选段）':''}
              </option>)}
            </optgroup>)}
          </select>
        </label>}
        {changed&&<button type="button" className="text-button" onClick={()=>setEvidence(undefined)}>移除原证据</button>}
        {!from&&!evidence&&base?.evidence&&!options.some(item=>sameEvidence(item,base.evidence))&&
          <small>上一版证据已变化或移除。需要附加证据时请重新选择。</small>}
        {!from&&evidence&&!changed&&<details className="decision-snapshot">
          <summary>预览将保存的证据快照</summary>
          <div tabIndex={0}>{evidence.body}</div>
        </details>}
        {issue&&<p role="alert">{issue}</p>}
      </div>
      <footer>
        <small>{base?'保留此前各版，确认后生成新版':'确认后设为现行判断'}</small>
        <button type="button" className="outline-button" onClick={onCancel}>取消</button>
        <button type="submit" className="primary-button" title="Ctrl + Enter"
          disabled={readOnly||!!stale||!!changed||!reason.trim()||(!from&&!text.trim())}>
          <Check size={14}/>{from?'确认恢复':'确认判断'}
        </button>
      </footer>
    </form>
  </Dialog>;
}

function EvidenceSnapshot({evidence,space,onNode}:{evidence:NonNullable<Decision['evidence']>;space:Workspace;onNode:Props['onNode']}) {
  const live=evidence.workspaceId?undefined:space.nodes.find(item=>item.id===evidence.nodeId);
  const status=evidence.workspaceName?'来自「'+evidence.workspaceName+'」':!live?'原节点已删除'
    :live.body!==evidence.body?'原文已变化':live.title!==evidence.title?'原节点已改名':'';
  return <section className="decision-snapshot" aria-label="证据快照">
    <div className="decision-line">
      <strong>证据快照</strong>
      {live&&<button className="text-button" type="button" onClick={()=>onNode(live.id)}>
        打开证据节点<ArrowUpRight size={13}/>
      </button>}
    </div>
      <p>{evidence.title}{evidence.excerpt?'（选段）':''}{status&&<small> · {status}</small>}</p>
    <div tabIndex={0}>{evidence.body}</div>
  </section>;
}

function DecisionHistory({node,space,onNode,readOnly,id,onSelect,onEdit,onClose}:Props & {
  id:string;onSelect:(id:string)=>void;onEdit:(restore?:string)=>void;onClose:()=>void;
}) {
  const versions=node.decisions!;
  const entry=versions.find(item=>item.id===id)??versions[versions.length-1];
  const index=versions.indexOf(entry);
  const current=index===versions.length-1;
  const from=entry.fromId?versions.findIndex(item=>item.id===entry.fromId):-1;
  return <Dialog title="判断历史" className="decision-history" onClose={onClose}>
    <div className="decision-subject" title={node.title}>{node.title}</div>
    <div className="decision-layout">
      <nav aria-label="判断版本">
        {[...versions].reverse().map((item,i)=>{
          const label='第 '+(versions.length-i)+' 版';
          const selected=entry===item;
          return <button key={item.id} type="button" aria-label={label} aria-current={selected||undefined}
            data-dialog-initial-focus={selected||undefined} onClick={()=>onSelect(item.id)}>
            <small>{label}{i===0&&' · 现行'}</small>
            <span>{item.text}</span>
          </button>;
        })}
      </nav>
      <article key={entry.id} tabIndex={0} aria-label="判断详情">
        <div className="decision-line">
          <strong>第 {index+1} 版 · {current?'现行':'已被第 '+(index+2)+' 版替代'}</strong>
          <small>{new Date(entry.at).toLocaleString('zh-CN')}</small>
        </div>
        {from>=0&&<small>恢复自第 {from+1} 版</small>}
        <p className="decision-statement">{entry.text}</p>
        <strong>判断依据</strong>
        <p>{entry.reason}</p>
        {entry.evidence&&<EvidenceSnapshot evidence={entry.evidence} space={space}
          onNode={nodeId=>{onClose();onNode(nodeId);}}/>}
      </article>
    </div>
    {!readOnly&&<footer><button type="button" className="outline-button" onClick={()=>onEdit(current?undefined:entry.id)}>
      {current?<><Pencil size={13}/>修订判断</>:<><RotateCcw size={13}/>恢复为新版</>}
    </button></footer>}
  </Dialog>;
}

export function NodeDecisions(props:Props) {
  const {node,readOnly}=props;
  const [panel,setPanel]=useState<Panel>();
  const versions=node.decisions??[];
  const current=versions.at(-1);
  const history=(id:string)=>setPanel({mode:'history',id});
  const edit=(restore?:string)=>setPanel({mode:'edit',restore});
  const close=()=>setPanel(undefined);
  if (!current && readOnly) return null;
  return <section className="node-decisions" aria-label="节点判断">
    {current?<><div className="detail-section-heading">
      <h3>现行判断</h3>
      <button type="button" className="text-button" aria-label="判断历史" onClick={()=>history(current.id)}>
        <History size={13}/>历史 · {versions.length}
      </button>
      {!readOnly&&<button type="button" className="text-button" aria-label="修订判断" onClick={()=>edit()}>
        <Pencil size={12}/>修订
      </button>}
    </div>
    <button type="button" className="decision-summary" title={current.text} aria-label="查看现行判断" onClick={()=>history(current.id)}>
      <span>{current.text}</span><ChevronRight size={13}/>
    </button></>:<button type="button" className="text-button" onClick={()=>edit()}><Plus size={13}/>记录判断</button>}
    {panel?.mode==='history'&&current&&<DecisionHistory {...props} id={panel.id} onSelect={history} onEdit={edit} onClose={close}/>}
    {panel?.mode==='edit'&&<DecisionForm {...props} restore={panel.restore} onClose={close}
      onCancel={()=>panel.restore?history(panel.restore):close()}/>}
  </section>;
}
