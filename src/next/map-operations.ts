import {useEffect, useRef, useState} from 'react';
import {invoke, isTauri} from '@tauri-apps/api/core';
import type {WorkbenchState} from './core';
import {syncTaskProgress, type MindNode} from './model';
import {materialTargetKey, nodeMaterialLimit} from './material-target';
import type {ChangeState} from './Sessions';
export type MapOperation = {
  seq: number; id: string; workspaceId: string; nodeId: string; sessionId: string; runId: string; at: number;
} & (
  {kind: 'progress' | 'update' | 'artifact'; payload: {text?: string; title?: string; body?: string; expectedBody?: string}} |
  {kind: 'subtasks'; payload: {tasks: {title: string; body: string}[]}} |
  {kind: 'material'; payload: {title: string; target: string}}
);
export function applyMapOperations(state: WorkbenchState, operations: MapOperation[]): WorkbenchState {
  let next=state;
  for(const op of operations) {
    if(op.seq<=(next.graphCursor||0))continue;
    const space=next.spaces.find(w=>w.id===op.workspaceId);
    const node=space?.nodes.find(n=>n.id===op.nodeId);
    if(!space || !node || space.nodes.some(n=>n.updates?.some(u=>u.id===op.id))) {
      next={...next,graphCursor:op.seq};
      continue;
    }
    let text=op.kind==='subtasks'||op.kind==='material'?'':op.payload.text||'';
    let body=node.body;
    let materials = node.materials;
    const nodes=[...space.nodes];
    if (op.kind === 'material') {
      const {title, target} = op.payload;
      const existing = materials ?? [];
      const key = materialTargetKey(target);
      if (existing.some(item => materialTargetKey(item.target) === key)) {
        next = {...next, graphCursor: op.seq};
        continue;
      }
      if (existing.length >= nodeMaterialLimit) break;
      materials = [...existing, {id: `mcp-material-${op.seq}`, title, target}];
      text = `关联素材：${title}`;
    }
    if(op.kind==='update'){if(body===op.payload.expectedBody)body=op.payload.body||'';else text=`AI 内容建议（原内容已变化，未覆盖）：\n${op.payload.body||''}`;}
    if(op.kind==='artifact'){
      const id=`artifact-${op.seq}`;
      if(nodes.length>=250)text='AI 产物未放入地图：节点数量已达上限。';
      else {const artifact:MindNode={id,parentId:node.id,side:node.side,kind:'artifact',title:op.payload.title||'AI 产物',body:op.payload.body||'',progress:0,due:'',updates:[{id:op.id,text:'从 AI 执行保留产物',at:op.at,sessionId:op.sessionId}]};if(!nodes.some(n=>n.id===id))nodes.push(artifact);text=`保留产物：${artifact.title}`;}
    }
    if(op.kind==='subtasks') {
      const additions=op.payload.tasks.map((task,index):MindNode=>({
        id:`subtask-${op.seq}-${index+1}`,parentId:node.id,side:node.side,kind:'idea',task:true,
        title:task.title,body:task.body,progress:0,due:'',
        updates:[{id:op.id,text:'从 AI 会话创建子任务',at:op.at,sessionId:op.sessionId}],
      })).filter(child=>!nodes.some(existing=>existing.id===child.id));
      if(nodes.length+additions.length>250)break;
      nodes.push(...additions);
      text=`创建 ${op.payload.tasks.length} 个子任务`;
    }
    const updated=nodes.map(n=>n.id===node.id?{
      ...n,body,...(op.kind==='subtasks'?{task:true}:{}),...(materials !== node.materials ? {materials} : {}),
      updates:[...(n.updates||[]),{id:op.id,text,at:op.at,sessionId:op.sessionId}],
    }:n);
    next={...next,graphCursor:op.seq,spaces:next.spaces.map(w=>w===space?{
      ...space,nodes:op.kind==='subtasks'?syncTaskProgress(updated):updated,
    }:w)};
  }
  return next;
}
export function useMapOperations(state: WorkbenchState, change: ChangeState, enabled: boolean) {
  const current=useRef(state);current.current=state;const [error,setError]=useState('');
  useEffect(()=>{if(!enabled || !isTauri())return;let alive=true;let polling=false;
    const poll=async()=>{
      if(polling)return;
      polling=true;
      try {
        const ops=await invoke<MapOperation[]>('graph_changes',{after:current.current.graphCursor||0});
        if(!alive)return;
        const before=current.current;
        const after=applyMapOperations(before,ops);
        if(after!==before)change(old=>old===before?after:applyMapOperations(old,ops));
        const pending = ops.find(op => op.seq > (after.graphCursor || 0));
        setError(pending ? (pending.kind === 'material' ? '素材区已满。移除一项素材后会继续同步。' : '地图空间不足。腾出节点后会继续同步 AI 子任务。') : '');
      }catch(e){if(alive)setError(`地图同步失败：${String(e)}`);}finally{polling=false;}
    };
    void poll();const timer=setInterval(()=>{void poll();},1000);window.addEventListener('focus',poll);return()=>{alive=false;clearInterval(timer);window.removeEventListener('focus',poll);};
  },[enabled,change]);return error;
}
