import {hubSessions} from './agent-hub';
import {focusedGroup} from './docking';
import {isTask} from './model';
import {mapGraph, type Workspace, type WorkbenchState} from './core';
import type {ParallelDraft} from './parallel-draft';

export const sections = {
  attention: '待处理', decision: '现行判断', task: '待办', draft: '未发草稿', result: '最近产物',
};
export type Section = keyof typeof sections;
export type Destination =
  | {kind:'node'; id:string}
  | {kind:'session'; id:string}
  | {kind:'parallel'; id?:string};
export type ResumeRow = {
  title:string; detail:string; target:Destination; at?:number; status?:string;
};

export function workContinuity(state:WorkbenchState, space:Workspace,
  parallel:ReadonlyArray<{nodeId?:string;draft:ParallelDraft}>=[],
  localDraft:(id:string)=>string|null=()=>null,
  readingId:(id:string)=>string|undefined=()=>undefined) {
  const rows:Record<Section,ResumeRow[]> = {attention:[], decision:[], task:[], draft:[], result:[]};
  const nodes=new Map(space.nodes.map(node=>[node.id,node]));
  const sessions=hubSessions(state).filter(entry=>entry.session.workspaceId===space.id);
  const sessionById=new Map(sessions.map(entry=>[entry.session.id,entry]));
  const drafts=new Map<string,string>();
  for (const entry of sessions) {
    const {session, status, label, preview, recent}=entry;
    const target={kind:'session' as const,id:session.id};
    const draft=localDraft(session.id)??session.draft;
    const attachments=session.draftFiles?.map(file=>file.name).join('、');
    const pending=!!draft.trim()||!!attachments;
    if (pending)drafts.set(session.id,draft.trim()||attachments||'');
    if (status==='input' || status==='error' || session.unread) {
      rows.attention.push({title:session.title,detail:preview,target,at:recent,
        status:(status==='input'||status==='error'?label:'待查看')+(pending?' · 有草稿':'')});
    } else if (pending) {
      rows.draft.push({title:session.title,detail:draft.trim()||attachments||'',target,status:entry.provider});
    }
  }
  for (const {nodeId,draft} of parallel) {
    const node=nodeId?nodes.get(nodeId):null;
    if(nodeId&&!node)continue;
    rows.draft.push({title:node?.title??space.name, detail:draft.common||draft.workers.map(w=>w.brief).filter(Boolean).join(' · '),
      target:{kind:'parallel',id:nodeId},status:'并行 × '+draft.workers.length});
  }
  const tasks=space.nodes.filter(n=>isTask(n)&&n.status!=='completed')
    .sort((a,b)=>(a.due||'9999').localeCompare(b.due||'9999'));
  for(const task of tasks) {
    const parent=task.parentId?nodes.get(task.parentId):undefined;
    rows.task.push({title:task.title,detail:task.body||parent?.title||space.name,
      target:{kind:'node',id:task.id},status:task.due||undefined});
  }
  for (const node of space.nodes) {
    const target={kind:'node' as const,id:node.id};
    const decision=node.decisions?.at(-1);
    if(decision)rows.decision.push({title:decision.text,detail:node.title+' · '+decision.reason,
      target,at:decision.at,status:decision.evidence?.title});
    if(node.kind==='artifact'&&node.body.trim()) {
      const parent=node.parentId?nodes.get(node.parentId):undefined;
      rows.result.push({title:node.title,detail:node.body,target,at:node.sourceMessage?.at,status:parent?.title});
    }
  }
  for(const items of [rows.decision,rows.result])items.sort((a,b)=>(b.at??0)-(a.at??0));
  // "上次停在" is based on the user's navigation, never on a background agent event.
  const active=focusedGroup(space.dock).activeId;
  let last:ResumeRow|undefined;
  const tabs=new Map(space.dock.tabs.map(tab=>[tab.id,tab]));
  for(const id of [active,...[...space.dock.recent].reverse()]) {
    const tab=tabs.get(id);
    if(tab?.kind==='session'){
      const entry=sessionById.get(tab.sessionId);
      if(entry){
        const session=entry.session;
        const draft=drafts.get(session.id);
        const anchor=readingId(session.id);
        const reading=anchor&&session.messages.find(item=>item.id===anchor)?.text;
        // Never replace the latest human location with a background event or an empty placeholder.
        if (draft||reading||session.messages.length||entry.status!=='idle')
          last={title:session.title,detail:reading||draft||entry.preview,
            status:reading?'上次读到':draft?'未发草稿':entry.provider,target:{kind:'session',id:session.id}};
      }
    }else if(tab?.kind==='map'){
      const graph=mapGraph(space,id);
      const node=nodes.get(graph.selectedId??graph.focusId??'');
      if(node)last={title:node.title,detail:node.decisions?.at(-1)?.text||node.body,
        target:{kind:'node',id:node.id},status:'地图'};
    }
    if(last)break;
  }
  return {rows,last};
}
