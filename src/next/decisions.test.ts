import {describe, expect, it} from 'vitest';
import {createSession, editNodeBody, initialWorkbench, parseWorkbench, renameMapNode, type WorkbenchState} from './core';
import {isDecisionEvidence, recordDecision, type DecisionRequest} from './decisions';
import {initialMapEditor, mapEditorReducer} from './map-editor';
import {copyMapBranch, deleteMapBranch, pasteMapBranch} from './node-operations';
import {durableWorkbench} from './persistence';

const draft: DecisionRequest = {id:'v1', at:20, text:' 暂停发布 ', reason:' 发现阻塞问题 ', evidenceId:'report'};
const body='## 验证记录\n\n切换工作区丢失草稿。\n';
function fixture() {
  const state=initialWorkbench();
  const nodes=state.spaces[0].nodes;
  nodes.push({...nodes[1], id:'report', parentId:'act', kind:'artifact', title:'试用反馈', body});
  nodes.push({...nodes[1], id:'doc', kind:'document', title:'回归用例', body:'恢复成功。'});
  return state;
}
function versions(state: WorkbenchState) {
  return state.spaces[0].nodes.find(item=>item.id==='act')!.decisions;
}
const save=(state:WorkbenchState, patch:Partial<DecisionRequest>={})=>
  recordDecision(state,'design','act',{...draft,...patch});

describe('node decision history',()=>{
  it('appends, restores by snapshot after source removal and never orders by clock time',()=>{
    const start=fixture();
    const first=save(start);
    const second=save(first,{id:'v2',at:15,text:'继续发布',reason:'复现问题已解决',evidenceId:'doc'});
    const removed=deleteMapBranch(second,'design','report');
    const restored=save(removed,{id:'v3',at:16,text:'忽略输入',reason:'原问题重现',fromId:'v1',evidenceId:undefined});
    const history=versions(parseWorkbench(JSON.parse(JSON.stringify(durableWorkbench(restored)))))!;
    expect(versions(start)).toBeUndefined();
    expect(versions(first)).toHaveLength(1);
    expect(versions(second)).toHaveLength(2);
    expect(history.map(v=>v.id)).toEqual(['v1','v2','v3']);
    expect(history[0]).toMatchObject({text:'暂停发布',reason:'发现阻塞问题',evidence:{nodeId:'report',title:'试用反馈',body}});
    expect(history[1].evidence?.body).toBe('恢复成功。');
    expect(history[2]).toEqual({...history[0],id:'v3',at:16,reason:'原问题重现',fromId:'v1'});
    expect(versions(restored)![2].evidence).not.toBe(versions(restored)![0].evidence);
  });

  it('rejects duplicate confirmations, but permits changed evidence even when the conclusion is unchanged',()=>{
    const first=save(fixture());
    expect(()=>save(first,{id:'v2',at:25})).toThrow(/重复确认/);
    const edited=editNodeBody(renameMapNode(first,'design','report','补测'),'design','report','增加复现步骤。');
    const second=save(edited,{id:'v2',at:25});
    expect(versions(second)?.[0].evidence).toMatchObject({title:'试用反馈',body});
    expect(versions(second)?.[1].evidence).toMatchObject({title:'补测',body:'增加复现步骤。'});
    expect(second.sessions).toBe(first.sessions);
    expect(second.spaces[0].dock).toBe(first.spaces[0].dock);
  });

  it('takes only the explicitly saved reference excerpt and can restore it after removing both links',()=>{
    const state=fixture();
    const origin=state.spaces[1];
    origin.nodes[1].body='未选择的原文';
    const node=state.spaces[0].nodes.find(n=>n.id==='act')!;
    const snapshot={workspaceId:origin.id,workspaceName:origin.name,nodeId:origin.nodes[1].id,
      title:'检视结论',body:'只保留这句。',excerpt:true};
    node.references=[{id:'ref',at:10,...snapshot}];
    const request={...draft,evidenceId:undefined,referenceId:'ref'};
    expect(()=>recordDecision(state,'design','think',request)).toThrow(/引用/);
    expect(()=>save(state,{referenceId:'ref'})).toThrow(/一份/);
    const first=save(state,request);
    expect(versions(first)![0].evidence).toEqual({...snapshot,referenceId:'ref'});
    expect(()=>save(first,{...request,id:'v2',fromId:'v1'})).toThrow(/恢复/);
    const second=save(first,{id:'v2',text:'继续发布'});
    second.spaces.splice(1,1);
    delete second.spaces[0].nodes.find(n=>n.id==='act')!.references;
    const restored=save(parseWorkbench(second),{id:'v3',fromId:'v1',reason:'复测依然失败',evidenceId:undefined});
    expect(versions(parseWorkbench(restored))!.at(-1)?.evidence).toEqual({...snapshot,referenceId:'ref'});
    versions(restored)!.at(-1)!.evidence!.workspaceName='篡改的来源';
    expect(()=>parseWorkbench(restored)).toThrow(/恢复/);
  });

  it('works with undo/redo and omits decision history on a copied branch',()=>{
    const saved=mapEditorReducer(initialMapEditor(fixture()),{type:'edit',workspaceId:'design',at:20,update:s=>save(s)});
    expect(saved.error).toBe('');
    const undo=mapEditorReducer(saved,{type:'undo',workspaceId:'design'});
    expect(versions(undo.state)).toBeUndefined();
    const redo=mapEditorReducer(undo,{type:'redo',workspaceId:'design'});
    expect(versions(redo.state)).toEqual(versions(saved.state));
    const {nodes}=copyMapBranch(redo.state.spaces[0],'act')!;
    const pasted=pasteMapBranch(redo.state,'design','think',nodes,nodes.map(n=>'copy-'+n.id),'workspace');
    expect(pasted.spaces[0].nodes.find(n=>n.id==='copy-act')?.decisions).toBeUndefined();
    expect(versions(pasted)).toHaveLength(1);
  });

  it('rejects invalid targets, stale references, incomplete inputs and competing restoration requests',()=>{
    const state=save(fixture());
    state.spaces[1].nodes[1].kind='artifact';
    state.spaces[1].nodes[1].body='另一工作区';
    expect(()=>save({...state,activeId:'review'})).toThrow(/工作区/);
    expect(()=>recordDecision(state,'design','review-root',draft)).toThrow(/节点/);
    const patches:Partial<DecisionRequest>[]=[
      {id:'v1'}, {id:''}, {at:NaN}, {text:'\ud800'}, {text:' '}, {text:'字'.repeat(501)},
      {reason:' '}, {reason:'字'.repeat(2001)}, {evidenceId:'think'}, {evidenceId:'review-idea'},
      {evidenceId:'unavailable'}, {fromId:'v1'}, {fromId:'missing',evidenceId:undefined},
    ];
    for (const patch of patches) expect(()=>save(state,{id:'v2',text:'新判断',...patch})).toThrow(Error);
    expect(isDecisionEvidence({...state.spaces[0].nodes[0],kind:'document',body:' '})).toBe(false);
    expect(versions(state)).toHaveLength(1);
    expect(versions(save(state,{id:'v2',evidenceId:undefined}))!.at(-1)?.evidence).toBeUndefined();
  });

  it('validates stored history while accepting legacy nodes and missing original evidence',()=>{
    expect(versions(parseWorkbench(fixture()))).toBeUndefined();
    const state=save(fixture());
    const first=versions(state)![0];
    for(const entry of [
      first, {...first,id:'v2',fromId:'future'}, {...first,id:'v2',fromId:first.id,text:'与旧版不同'},
      {...first,id:'v2',fromId:first.id,evidence:undefined}, {...first,id:'v2',evidence:{...first.evidence!,body:''}},
    ]){
      const copy=structuredClone(state);
      versions(copy)!.push(entry);
      expect(()=>parseWorkbench(copy)).toThrow(/判断/);
    }
  });

  it('enforces UTF-8 snapshot limits without truncation and excludes separately stored native transcripts',()=>{
    const exact='🌱'.repeat(250_000);
    const state=editNodeBody(fixture(),'design','report',exact);
    expect(()=>save(editNodeBody(state,'design','report',exact+'!'))).toThrow(/1 MB/);
    const withChat=createSession(state,'design','act','native',1);
    withChat.sessions[0].integrationId='codex';
    withChat.sessions[0].messages=[{id:'reply',role:'assistant',at:2,text:'字'.repeat(5_000_000)}];
    expect(versions(save(withChat))![0].evidence?.body.length).toBe(exact.length);
    state.spaces[0].notes='字'.repeat(4_800_000);
    expect(()=>save(state)).toThrow(/16 MB/);
    expect(versions(state)).toBeUndefined();
  });
});
