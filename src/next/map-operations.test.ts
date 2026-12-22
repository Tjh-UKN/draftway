import {describe,expect,it} from 'vitest';
import {initialWorkbench,parseWorkbench} from './core';
import {applyMapOperations,type MapOperation} from './map-operations';

const plan:MapOperation={seq:3,id:'plan',workspaceId:'design',nodeId:'think',sessionId:'s',runId:'r',kind:'subtasks',at:1,
  payload:{tasks:[{title:'排查',body:'确认范围和影响'},{title:'验收',body:''}]}};

describe('AI map changes',()=>{
  it('preserves concurrent content edits and keeps progress independent',()=>{
    let state=initialWorkbench();const node=state.spaces[0].nodes[0];node.body='User edit';node.progress=20;
    const op:MapOperation={seq:1,id:'edit',workspaceId:state.activeId,nodeId:node.id,sessionId:'s',runId:'r',kind:'update',payload:{expectedBody:'old',body:'AI proposal',text:'Update'},at:1};
    state=applyMapOperations(state,[op]);expect(state.spaces[0].nodes[0].body).toBe('User edit');expect(state.spaces[0].nodes[0].updates?.[0].text).toContain('AI proposal');expect(state.spaces[0].nodes[0].progress).toBe(20);expect(applyMapOperations(state,[op])).toBe(state);expect(parseWorkbench(JSON.parse(JSON.stringify(state)))).toEqual(state);
  });
  it('retains artifacts only for explicit operations, with source and no layout changes',()=>{
    const state=initialWorkbench();const node=state.spaces[0].nodes[0];const op:MapOperation={seq:2,id:'keep',workspaceId:state.activeId,nodeId:node.id,sessionId:'s',runId:'r',kind:'artifact',payload:{title:'Design',body:'Result'},at:1};
    const next=applyMapOperations(state,[op]);expect(next.spaces[0].nodes).toHaveLength(state.spaces[0].nodes.length+1);expect(next.spaces[0].nodes.at(-1)?.updates?.[0].sessionId).toBe('s');expect(next.spaces[0].dock).toBe(state.spaces[0].dock);expect(next.sessions).toBe(state.sessions);
  });

  it('links materials to the existing node and deduplicates equivalent paths', () => {
    const state = initialWorkbench();
    const space = state.spaces[0];
    const node = space.nodes[0];
    node.materials = [{id: 'manual', title: '已有素材', target: 'C:\\work\\notes.md', output: true}];
    const op: MapOperation = {seq: 1, id: 'attach', workspaceId: space.id, nodeId: node.id, sessionId: 's', runId: 'r',
      kind: 'material', at: 1, payload: {title: '模板', target: 'C:\\work\\template.html'}};
    const duplicate = {...op, seq: 2, id: 'duplicate', payload: {...op.payload, target: '/mnt/c/work/template.html'}};
    const next = applyMapOperations(state, [op, duplicate]);
    expect(next.spaces[0].nodes).toHaveLength(space.nodes.length);
    expect(next.spaces[0].nodes[0].materials).toEqual([...node.materials, {id: 'mcp-material-1', ...op.payload}]);
    expect(next.spaces[0].nodes[0].updates).toEqual([{id: op.id, text: '关联素材：模板', at: op.at, sessionId: op.sessionId}]);
    expect(next.graphCursor).toBe(2);
    expect(parseWorkbench(JSON.parse(JSON.stringify(next)))).toEqual(next);
  });

  it('adds real task children and preserves concurrent edits and the open view',()=>{
    const state=initialWorkbench();
    const space=state.spaces[0];
    const parent=space.nodes.find(n=>n.id===plan.nodeId)!;
    parent.body='Concurrent edit';
    const next=applyMapOperations(state,[plan]);
    const updated=next.spaces[0];
    expect(updated.nodes.find(n=>n.id===parent.id)).toMatchObject({task:true,body:'Concurrent edit'});
    expect(updated.nodes.slice(-2)).toMatchObject([
      {id:'subtask-3-1',parentId:parent.id,side:-1,kind:'idea',task:true,progress:0,title:'排查',body:'确认范围和影响',updates:[{sessionId:'s'}]},
      {id:'subtask-3-2',parentId:parent.id,task:true,title:'验收',body:''},
    ]);
    expect(updated.graph).toBe(space.graph);
    expect(next.sessions).toBe(state.sessions);
    expect(applyMapOperations(next,[plan])).toBe(next);
    expect(parseWorkbench(JSON.parse(JSON.stringify(next)))).toEqual(next);
  });

  it('keeps a batch pending while a concurrent edit leaves insufficient room',()=>{
    const state=initialWorkbench();
    const nodes=state.spaces[0].nodes;
    const template=nodes[1];
    nodes.push(...Array.from({length:249-nodes.length},(_,index)=>({...template,id:`local-${index}`})));
    expect(applyMapOperations(state,[plan])).toBe(state);
    nodes.pop();
    const next=applyMapOperations(state,[plan]);
    expect(next.graphCursor).toBe(plan.seq);
    expect(next.spaces[0].nodes).toHaveLength(250);
  });
});
