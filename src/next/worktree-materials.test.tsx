import {it,expect} from 'vitest';
import {renderToStaticMarkup} from 'react-dom/server';
import {snapshotOrigin} from './NodeMaterials';
import {SessionReview} from './SessionReview';
import {initialWorkbench,createSession} from './core';

const target = 'C:/app/agents/workspaces/design/.draftway-snapshots/session/run/results/report.html';

it('recognizes only local snapshot paths belonging to the requested workspace',()=>{
  expect(snapshotOrigin(target.replaceAll('/','\\'),'design')).toEqual({
    sessionId:'session',runId:'run',relative:'results/report.html',
  });
  expect(snapshotOrigin(target,'other')).toBeUndefined();
  expect(snapshotOrigin(target.replace('C:','https://example.org'),'design')).toBeUndefined();
  expect(snapshotOrigin(target.replace('results','..'),'design')).toBeUndefined();
});

it('finds the correct archived version across nodes, even without the original assistant link',()=>{
  const state=createSession(initialWorkbench(),'design','simplicity','session',1,'codex');
  const session=state.sessions.find(s=>s.id==='session')!;
  session.messages=[{id:'run-user',role:'user',at:1,text:'生成报告'}];
  const space=state.spaces.find(s=>s.id==='design')!;
  const other=space.nodes.find(n=>n.id!=='simplicity')!;
  other.materials=[
    {id:'one',target,title:'report.html'},
    {id:'two',target:target.replace('/session/','/else/'),title:'other-report.html'},
  ];
  const html=renderToStaticMarkup(<SessionReview state={state} session={session} onSave={()=>{}}
    onBeside={()=>{}} onJump={()=>{}} onClose={()=>{}} readOnly={false}/>);
  expect(html).toContain('保留快照');
  expect(html).toContain('results/report.html');
  expect(html).toContain('生成报告');
  expect(html).not.toContain('other-report.html');
});
