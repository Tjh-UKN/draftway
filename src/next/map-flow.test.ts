import {expect,it} from 'vitest';
import {addSubtask,createSession,initialWorkbench,openMapTab,parseWorkbench} from './core';
import {taskChildren,isTask} from './model';
import {assignTasks} from './session-work';
import {durableWorkbench} from './persistence';
import {commonOrigin,replyParent,replyTitle,revealNode} from './map-flow';
import {retainReply} from './retained-reply';

it('persists a shared origin through parallel drafting without changing instructions or adopting an unrelated node',()=>{
  const state=initialWorkbench();
  const tasks=['one','two'].map(id=>({id,runId:id+'-run',label:id,text:id,backend:'codex' as const}));
  expect(assignTasks(state,'design',tasks,true,true,100,'review-root')).toBe(state);
  const assigned=assignTasks(state,'design',tasks,true,false,100,'think');
  const {spaces,sessions}=parseWorkbench(JSON.parse(JSON.stringify(durableWorkbench(assigned))));
  expect(sessions.map(item=>item.draft)).toEqual(['one','two']);
  const entries=sessions.map(session=>({session}));
  expect(commonOrigin(spaces[0],entries)).toBe('think');
  expect(commonOrigin(spaces[1],entries)).toBeNull();
  sessions[0].nodeId='act';
  expect(commonOrigin(spaces[0],entries)).toBeNull();
  expect(commonOrigin(spaces[0],[])).toBeNull();
});

it('respects the primary node, valid secondary links, and workspace boundaries in that order',()=>{
  const {spaces,sessions}=createSession(initialWorkbench(),'design','act','session',1);
  const session={...sessions[0],linkedNodeIds:['removed','think']};
  expect(replyParent(spaces[0],session)?.id).toBe('act');
  expect(replyParent(spaces[0],{...session,nodeId:null})?.id).toBe('think');
  expect(replyParent(spaces[0],{...session,nodeId:null,linkedNodeIds:[]})?.id).toBe('northstar');
  expect(replyParent(spaces[1],session)).toBeUndefined();
  expect(replyTitle('## **关键判断** 与 [证据](example)\n细节','备用')).toBe('关键判断 与 证据');
  expect(replyTitle('###','备用')).toBe('备用');
  expect(replyTitle('文'+'🪴'.repeat(30),'备用')).toBe('文'+'🪴'.repeat(23));
});

it('reveals only the ancestry of the link target and preserves an unrelated map tab',()=>{
  const state=initialWorkbench();
  const initial=state.spaces[0];
  initial.graph={...initial.graph,collapsed:['act','think','northstar'],focusId:'think'};
  state.spaces[0]=openMapTab(initial,initial.dock.activeGroupId,'second');
  const other=state.spaces[0].dock.tabs.find(tab=>tab.id==='second');
  const result=revealNode(state,'design','link');
  expect(result.spaces[0].graph).toMatchObject({selectedId:'link',collapsed:['think'],focusId:null});
  expect(result.spaces[0].dock.tabs.find(tab=>tab.id==='second')).toEqual(other);
  expect(revealNode(state,'design','composition').spaces[0].graph.focusId).toBe('think');
  expect(revealNode(state,'design','invalid')).toBe(state);
});

it('a follow-up task is actionable without turning its source artifact into a task',()=>{
  const start=createSession(initialWorkbench(),'design','act','session',1);
  const message={role:'assistant' as const,id:'msg',at:2,text:'结论'};
  start.sessions[0].messages.push(message);
  const state=retainReply(start,{sessionId:'session',message,parentId:'act',title:'结论',nodeId:'result',at:3});
  const next=addSubtask(state,'design','result','todo','workspace');
  const {nodes}=parseWorkbench(JSON.parse(JSON.stringify(next))).spaces[0];
  const result=nodes.find(item=>item.id==='result')!;
  expect(result.kind).toBe('artifact');
  expect(isTask(result)).toBe(false);
  expect(taskChildren(nodes,result.id).map(node=>node.id)).toEqual(['todo']);
  expect(taskChildren(nodes,'act').some(node=>node.id==='todo')).toBe(true);
});
