import {expect,it} from 'vitest';
import {createSession,initialWorkbench,parseWorkbench,type Message} from './core';
import {focusedGroup,groups,initialDock,validateDock,type DockTab} from './docking';
import {durableWorkbench} from './persistence';
import {canStartQueuedMessage} from './chat-queue';
import {answerSnapshot,assignTasks,beside,branchDraft,collectOutputs,openBeside} from './session-work';

it('creates ten independent tasks, requires native acknowledgement and never auto-sends drafts',()=>{
  const tasks=Array.from({length:10},(_,i)=>({id:'parallel-'+i,runId:'run-'+i,backend:'codex' as const,text:'task '+i,label:'task '+i}));
  const draft=assignTasks(initialWorkbench(),'design',tasks,true,false,100);
  const restored=parseWorkbench(JSON.parse(JSON.stringify(durableWorkbench(draft))));
  expect(restored.sessions.map(s=>s.parallelBatch)).toEqual(tasks.map(()=>tasks[0].id));
  expect(draft.sessions.map(s=>s.draft)).toEqual(tasks.map(t=>t.text));
  expect(draft.sessions.every(s=>!s.queuedMessages?.length)).toBe(true);
  const queued=assignTasks(initialWorkbench(),'design',tasks,true,true,100);
  expect(queued.sessions.map(s=>s.queuedMessages?.[0].text)).toEqual(tasks.map(t=>t.text));
  expect(canStartQueuedMessage(queued,tasks[0].id,tasks[0].runId)).toBe(false);
  queued.sessions[0].nativeRevision=1;
  expect(canStartQueuedMessage(queued,tasks[0].id,tasks[0].runId)).toBe(true);
  expect(canStartQueuedMessage(queued,tasks[0].id,tasks[1].runId)).toBe(false);
  expect(parseWorkbench(JSON.parse(JSON.stringify(durableWorkbench(queued)))).sessions.every(s=>s.queuePaused)).toBe(true);
});
const messages:Message[]=[
  {id:'p',at:1,role:'user',text:'整理资料',files:[{kind:'reference',name:'memo.txt',path:'C:/work/memo.txt'}]},
  {id:'a',at:2,role:'assistant',text:'[文档](https://example.org/doc)'},
  {id:'steer-i',at:3,role:'user',text:'再检查一次'},
  {id:'b',at:4,role:'assistant',text:'[文档](https://example.org/doc) 和 `result.md`'},
  {id:'q',at:5,role:'user',text:'另一项任务'},
];

it('groups repeated references with source links and omits user attachments',()=>{
  const results=collectOutputs(messages,'C:/work');
  expect(results).toHaveLength(2);
  expect(results.find(r=>r.kind==='web')?.origins.map(m=>[m.turn,m.messageId])).toEqual([[1,'a'],[1,'b']]);
  expect(results.find(r=>r.kind==='file')?.title).toBe('result.md');
});
it('branches explicitly up to a selected message without attaching files or subsequent instructions',()=>{
  expect(branchDraft(messages,'a',false)).toBe(messages[1].text);
  expect(branchDraft(messages,'a',true)).toBe('用户：整理资料\n\n助手：'+messages[1].text);
  expect(branchDraft(messages,'missing',true)).toBe('');
});
const review:DockTab={id:'review',kind:'review',title:'审查',files:[]};
it('leaves the source visible, reuses an adjacent pane and avoids duplicates',()=>{
  const original=initialDock(['chat'],'chat');
  const split=beside(original,'chat',review,'right');
  const next=beside(split,'chat',{...review,id:'other'},'unneeded');
  const reopen=beside(next,'chat',review,'unneeded');
  expect(groups(reopen.root).map(g=>g.activeId)).toEqual(['chat','review']);
  expect(reopen.tabs.filter(t=>t.id===review.id)).toHaveLength(1);
  expect(focusedGroup(reopen).id).toBe('right');
  expect(original.root.kind).toBe('group');
  validateDock(reopen,['chat']);
});
it('moves an open peer alongside the original and round-trips through workspace storage',()=>{
  let state=createSession(initialWorkbench(),'design',null,'a',1);
  state=createSession(state,'design',null,'b',2);
  const [first,second]=state.sessions;
  const next=openBeside(state,first,{id:second.id,kind:'session',sessionId:second.id,title:second.title},'peer');
  const restored=parseWorkbench(JSON.parse(JSON.stringify(next)));
  expect(groups(restored.spaces[0].dock.root).map(g=>g.activeId)).toEqual(['a','b']);
  expect(answerSnapshot({...first,messages})?.text).toBe(messages[3].text);
});
