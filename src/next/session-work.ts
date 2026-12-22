import type {AgentSession, Message, WorkbenchState} from './core';
import {createSession,openSession,updateWorkspace} from './core';
import {groups, moveDockTab, openDockTab, selectDockTab, type DockState, type DockTab} from './docking';
import {materialTargetKey, type MaterialTarget} from './material-target';
import {sessionMaterials} from './session-materials';
import {boundedText} from './text';
import {agentNames} from './integrations';

export type Assignment={id:string;runId:string;backend:keyof typeof agentNames;text:string;label:string};
export function taskTitle(t:Assignment,index:number){
  return boundedText((index+1)+' · '+t.label.split('\n')[0],60);
}

// Queue items only become eligible when the corresponding native session acknowledges creation.
export function assignTasks(state:WorkbenchState,workspaceId:string,tasks:Assignment[],native:boolean,send:boolean,at:number,nodeId:string|null=null){
  const space=state.spaces.find(w=>w.id===workspaceId);
  if(!space||!tasks.length||(nodeId&&!space.nodes.some(node=>node.id===nodeId)))return state;
  let next=state;
  tasks.forEach((task,i)=>{
    next=createSession(next,workspaceId,nodeId,task.id,at+i,task.backend,taskTitle(task,i));
    const queued=native&&send;
    next={...next,sessions:next.sessions.map(s=>s.id!==task.id?s:{
      ...s,parallelBatch:tasks[0].id,cwd:space.cwd,integrationId:native?task.backend:s.integrationId,draft:queued?'':task.text,
      queuedMessages:queued?[{id:task.runId,text:task.text}]:undefined,
    })};
  });
  next=openSession(next,tasks[0].id);
  return updateWorkspace(next,workspaceId,w=>({...w,sessionPanelOpen:false}));
}

export type Origin = {messageId:string; turn:number; prompt:string; at:number};
export type Output = MaterialTarget & {key:string; origins:Origin[]};

// References in a reply are candidates. They are never evidence that the agent created a file.
export function collectOutputs(messages:readonly Message[], cwd?:string) {
  const rows = new Map<string,Output>();
  let turn=0, prompt='';
  for(const message of messages){
    if(message.role==='user'){
      if(!message.id.startsWith('steer-') || !turn) turn++;
      prompt=message.text.trim().slice(0,110) || message.files?.map(file=>file.name).join('、') || '';
      continue;
    }
    for(const target of sessionMaterials([message],cwd)){
      const key=materialTargetKey(target.target);
      const origins=rows.get(key)?.origins ?? [];
      origins.push({messageId:message.id,turn,prompt,at:message.at});
      rows.delete(key);
      rows.set(key,{...target,key,origins});
    }
  }
  return [...rows.values()].reverse();
}

export function branchDraft(messages:readonly Message[], id:string, history:boolean) {
  const i=messages.findIndex(m=>m.id===id);
  if(i<0)return '';
  if(!history)return messages[i].text;
  return messages.slice(0,i+1).filter(m=>m.text.trim()).map(m=>
    (m.role==='user'?'用户':'助手')+'：'+m.text
  ).join('\n\n');
}

// Reuse the other pane, never create a fresh column for every review.
export function beside(dock:DockState, anchor:string, tab:DockTab, groupId:string) {
  const panes=groups(dock.root);
  const source=panes.find(p=>p.tabs.includes(anchor));
  if(!source||anchor===tab.id)return dock;
  const owner=panes.find(p=>p.tabs.includes(tab.id));
  const other=panes.find(p=>p.id!==source.id);
  const next=selectDockTab(dock,anchor);
  if(owner&&owner!==source)return selectDockTab(next,tab.id);
  if(other)return owner?moveDockTab(next,tab.id,other.id):openDockTab(next,tab,other.id);
  return moveDockTab(openDockTab(next,tab),tab.id,source.id,undefined,'right',groupId);
}

export function openBeside(state:WorkbenchState, session:AgentSession, tab:DockTab, groupId:string) {
  return updateWorkspace(state,session.workspaceId,space=>({...space,dock:beside(space.dock,session.id,tab,groupId)}));
}

export function answerSnapshot(session:AgentSession) {
  for(let i=session.messages.length-1;i>=0;i--){
    const m=session.messages[i];
    if(m.role==='assistant'&&m.text.trim())return {
      name:boundedText(session.title,64)+' · '+(session.agentId??'Agent')+'.md',text:m.text,
    };
  }
}
