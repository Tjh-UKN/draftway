import {it,expect} from 'vitest';
import {createSession,initialWorkbench,parseWorkbench,type WorkbenchState} from './core';
import {copyMapBranch,pasteMapBranch} from './node-operations';
import {initialMapEditor,mapEditorReducer} from './map-editor';
import {durableWorkbench} from './persistence';
import {addReference,createReferenceDraft,referenceCandidates,referenceDraft,removeReference} from './references';

const input={id:'ref',at:1,sourceSpaceId:'review',sourceNodeId:'review-idea'};
function example() {
  const start=createSession(initialWorkbench(),'design','act','old',1);
  start.sessions[0].draft='原草稿';
  const source=start.spaces[1].nodes.find(n=>n.id==='review-idea')!;
  source.kind='artifact';
  source.body='第一段\r\n第二段';
  source.title='远程访谈';
  return start;
}
const refs=(state:WorkbenchState)=>state.spaces[0].nodes.find(n=>n.id==='act')!.references;
const reload=(s:WorkbenchState)=>parseWorkbench(JSON.parse(JSON.stringify(durableWorkbench(s))));

it('only imports selected content, with a stable snapshot after the source is gone',()=>{
  const start=example();
  expect(referenceCandidates(start,'design').map(i=>i.node.id)).toEqual(['review-idea']);
  expect(referenceCandidates(start,'review')).toHaveLength(0);
  const next=addReference(start,'design','act',{...input,excerpt:'第二段'});
  expect(next.sessions).toBe(start.sessions);
  expect(refs(next)).toEqual([expect.objectContaining({body:'第二段',excerpt:true,workspaceId:'review'})]);
  const restored=reload({...next,spaces:next.spaces.filter(s=>s.id!=='review')});
  expect(JSON.stringify(restored)).not.toContain('第一段');
  const drafted=createReferenceDraft(restored,'design','act','ref','pi',true,'new',10);
  const {sessions,runs}=reload(drafted);
  expect(sessions[0].draft).toBe('原草稿');
  expect(sessions[1]).toMatchObject({nodeId:'act',integrationId:'pi',workspaceId:'design',messages:[]});
  expect(sessions[1].title).not.toContain('远程访谈');
  expect(sessions[1].draft).toContain('第二段');
  expect(sessions[1].draft).not.toContain('第一段');
  expect(sessions[1].queuedMessages).toBeUndefined();
  expect(runs).toHaveLength(0);
});

it('rejects stale, duplicate, invalid and over-limit references without modifying the destination',()=>{
  const start=example();
  expect(()=>addReference(start,'design','act',{...input,sourceSpaceId:'design'})).toThrow();
  expect(()=>addReference(start,'design','act',{...input,sourceNodeId:'review-event'})).toThrow();
  expect(()=>addReference(start,'design','act',{...input,excerpt:'已失效'})).toThrow();
  const next=addReference(start,'design','act',input);
  expect(()=>addReference(next,'design','act',{...input,id:'same'})).toThrow(/相同/);
  expect(()=>referenceDraft({...refs(next)![0],body:'x'.repeat(20000)})).toThrow(/20000/);
  const other=addReference(next,'design','act',{...input,id:'other',excerpt:'第一段'});
  expect(refs(other)).toHaveLength(2);
  const invalid=structuredClone(next);
  refs(invalid)![0].workspaceId='design';
  expect(()=>reload(invalid)).toThrow();
  start.spaces[1].nodes.find(n=>n.id==='review-idea')!.body='文'.repeat(333334);
  expect(()=>addReference(start,'design','act',input)).toThrow(/1 MB/);
  expect(refs(start)).toBeUndefined();
});

it('undo restores a removed reference and a copied branch never silently inherits it',()=>{
  const next=addReference(example(),'design','act',input);
  const removed=mapEditorReducer(initialMapEditor(next),{type:'edit',workspaceId:'design',at:2,
    update:s=>removeReference(s,'design','act','ref')});
  expect(refs(removed.state)).toBeUndefined();
  const undo=mapEditorReducer(removed,{type:'undo',workspaceId:'design'}).state;
  expect(refs(undo)).toEqual(refs(next));
  const original=copyMapBranch(undo.spaces[0],'act')!;
  const pasted=pasteMapBranch(undo,'design','think',original.nodes,original.nodes.map((_,i)=>'copy'+i),'workspace');
  expect(pasted.spaces[0].nodes.find(n=>n.id==='copy0')!.references).toBeUndefined();
});
