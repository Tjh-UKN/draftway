import {renderToStaticMarkup} from 'react-dom/server';
import {expect, it, vi} from 'vitest';
import type {AgentSession, Run, RunActivity} from './core';
import {LiveRunBar, TranscriptActivities} from './RunActivity';
import {activityByMessage, SessionTranscripts} from './session-transcript';

const session: AgentSession = {
  id:'chat', workspaceId:'work', nodeId:null, integrationId:'codex', nativeRevision:2,
  title:'Codex', messages:[], draft:'', unread:false, createdAt:0,
};
const step: RunActivity = {id:'test', kind:'command', status:'running', title:'执行命令', detail:'npm test'};
const run: Run = {id:'run', sessionId:session.id, state:'running', startedAt:1, dueAt:1, activity:[step]};
const render = (value: Run, store?: SessionTranscripts) =>
  renderToStaticMarkup(<LiveRunBar run={value} session={session} store={store}/>);

it('uses live output only for the latest executing step in this turn', () => {
  const store = new SessionTranscripts();
  store.replace(session.id, 2, []);
  const frame = (revision:number, runId: string) => store.apply({
    id:session.id, baseRevision:2, revision, messages:[],
    activity:{runId, items:[{...step, output:'previous line\n23 tests passed'}]},
  });
  frame(3, 'another');
  expect(render(run, store)).toContain('npm test');
  frame(4, run.id);
  const html = render(run, store);
  expect(html).toContain('23 tests passed');
  expect(html).not.toContain('previous line');
  expect(render({...run, activity:[{...step, status:'completed'}]}, store)).not.toContain('23 tests passed');
});

it('gives user requests and stopping priority over progress and hides settled or unrelated runs', () => {
  const waiting = render({...run, state:'needs_input'});
  expect(waiting).toContain('等待你的操作');
  expect(waiting).not.toContain('spinning');
  expect(waiting).not.toContain('npm test');
  expect(render({...run, stopping:true})).toContain('正在停止');
  expect(render({...run, state:'interrupted'})).toBe('');
  expect(render({...run, sessionId:'other'})).toBe('');
});

it('does not surface reasoning fields or count them as operations', () => {
  const thought: RunActivity = {...step, kind:'thinking', title:'secret', detail:'secret', subject:'secret', output:'secret'};
  const html = render({...run, activity:[thought]});
  expect(html).toContain('思考中');
  expect(html).not.toMatch(/secret|1 步/);
});

it('prioritizes a running command over a later plan refresh or reasoning entry', () => {
  const html = render({...run, activity:[
    step, {...step, id:'plan', kind:'plan', title:'执行计划'},
    {...step, id:'thought', kind:'thinking', title:'secret', output:'secret'},
  ]});
  expect(html).toContain('npm test');
  expect(html).toContain('2 步');
  expect(html).not.toMatch(/执行计划|secret/);
});

it('reports elapsed wall time and failed attempts without assuming a final step count', () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(3_728_001);
  try {
    const html = render({...run, activity:[{...step, id:'first', status:'failed'}, step]});
    expect(html).toContain('1:02:08');
    expect(html).toContain('1 项失败');
    expect(html).toContain('2 步');
  } finally { now.mockRestore(); }
});

it('keeps failed searches visible and provides output and step copy controls', () => {
  const query: RunActivity = {...step, kind:'search', status:'completed', title:'搜索网页'};
  const entries = activityByMessage([{...run, activity:[query, {...query, id:'bad', status:'failed', output:'timeout'}]}]);
  const html = renderToStaticMarkup(<TranscriptActivities entries={entries.get('run-user')!}/>);
  expect(html).not.toContain('activity-search-group');
  expect(html).toContain('复制步骤详情');
  expect(html).toContain('复制输出摘录');
  expect(html).toContain('失败');
});
