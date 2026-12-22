import {expect,it} from 'vitest';
import {workContinuity} from './continuity';
import {createSession,initialWorkbench,openSession} from './core';
import {recordDecision} from './decisions';

it('uses navigation for the last row, not fresh background activity or a blank tab',()=>{
  let state=createSession(initialWorkbench(),'review','review-root','outside',10);
  state=createSession(state,'design','think','read',20);
  state=createSession(state,'design','act','wait',30);
  state.sessions[0].unread=true;
  state.sessions[1].messages=[
    {id:'a',role:'assistant',text:'上次阅读',at:21},
    {id:'b',role:'assistant',text:'新回复',at:60},
  ];
  state.sessions[2].draft='提醒我检查';
  state.runs.push({id:'r',state:'needs_input',sessionId:'wait',startedAt:100,dueAt:110});
  state=openSession(state,'read');
  state=createSession(state,'design',null,'blank',120);
  const result=workContinuity(state,state.spaces[0],[],undefined,id=>id==='read'?'a':undefined);
  expect(result.last).toMatchObject({detail:'上次阅读',target:{kind:'session',id:'read'}});
  expect(result.rows.attention.map(r=>r.target.id)).toEqual(['wait']);
  expect(result.rows.attention[0].status).toContain('有草稿');
  expect(result.rows.draft).toHaveLength(0);
});

it('keeps only active decisions, excludes completed tasks, and resumes a parallel draft on an existing node',()=>{
  let state=initialWorkbench();
  const origin=state.spaces[0];
  origin.graph.selectedId='think';
  origin.nodes.find(n=>n.id==='link')!.status='completed';
  origin.nodes.find(n=>n.id==='spaces')!.due='2026-12-18';
  origin.nodes.find(n=>n.id==='experience')!.due='2026-12-17';
  state=recordDecision(state,'design','think',{id:'old',at:7,text:'初始判断',reason:'A'});
  state=recordDecision(state,'design','think',{id:'current',at:4,text:'新判断',reason:'B'});
  const draft={common:'检查草稿',workers:[]};
  const {rows,last}=workContinuity(state,state.spaces[0],[{draft,nodeId:'gone'},{draft,nodeId:'link'},{draft}]);
  expect(rows.decision.map(r=>r.title)).toEqual(['新判断']);
  expect(last?.detail).toBe('新判断');
  expect(rows.task.map(r=>r.target.id)).toEqual(['experience','spaces']);
  expect(rows.draft.map(r=>r.target)).toEqual([{kind:'parallel',id:'link'},{kind:'parallel'}]);
});

it('uses a newer local draft and respects an explicitly cleared value',()=>{
  const state=createSession(initialWorkbench(),'design','think','session',10);
  state.sessions[0].draft='旧草稿';
  const result=workContinuity(state,state.spaces[0],[],()=> '新草稿');
  expect(result.rows.draft[0].detail).toBe('新草稿');
  expect(result.last).toMatchObject({status:'未发草稿',detail:'新草稿'});
  const cleared=workContinuity(state,state.spaces[0],[],()=> '');
  expect(cleared.rows.draft).toHaveLength(0);
  expect(cleared.last).toBeUndefined();
});
