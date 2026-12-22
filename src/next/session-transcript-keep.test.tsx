import {renderToStaticMarkup} from 'react-dom/server';
import {expect, it} from 'vitest';
import type {AgentSession, Run} from './core';
import {SessionTranscript} from './SessionTranscript';
import {SessionTranscripts} from './session-transcript';

const session:AgentSession={
  id:'s',workspaceId:'w',nodeId:null,integrationId:'pi',nativeRevision:1,
  title:'Review',draft:'',unread:false,createdAt:0,
  messages:[
    {id:'first-user',role:'user',text:'问题',at:1},
    {id:'first-assistant',role:'assistant',text:'答复',at:2},
    {id:'empty',role:'assistant',text:'   ',at:2},
    {id:'active-user',role:'user',text:'继续',at:3},
    {id:'active-assistant-pi-1-0',role:'assistant',text:'第二轮',at:4},
  ],
};
const run:Run={id:'active',sessionId:'s',state:'running',startedAt:3,dueAt:4};
function actions(opts:{runs?:Run[];store?:SessionTranscripts;demo?:boolean;kept?:string[]}={}) {
  const html=renderToStaticMarkup(<SessionTranscript session={session} provider="Pi" demo={!!opts.demo} visible
    onKeep={()=>{}} keptIds={new Set(opts.kept)} store={opts.store} activityRuns={opts.runs}>
    {null}
  </SessionTranscript>);
  return html.match(/<button\b[^>]*aria-label="(?:保留到地图|查看地图产物)"[^>]*>/g)??[];
}

it('offers a single map action per nonblank answer, with an open action for an existing product',()=>{
  const buttons=actions({demo:true,kept:['first-assistant']});
  expect(buttons).toHaveLength(2);
  expect(buttons[0]).toContain('查看地图产物');
  expect(buttons[1]).toContain('保留到地图');
});

it('blocks only answers belonging to the active turn and restores the action after completion',()=>{
  for(const state of ['running','needs_input'] as const) {
    const buttons=actions({runs:[{...run,state}]});
    expect(buttons[0]).not.toContain('disabled');
    expect(buttons[1]).toContain('disabled');
  }
  expect(actions({runs:[{...run,state:'succeeded'}]})[1]).not.toContain('disabled');
});

it('guards a changed live frame before the run metadata arrives without disabling earlier answers',()=>{
  const store=new SessionTranscripts();
  store.replace(session.id,1,session.messages);
  store.apply({id:session.id,revision:2,baseRevision:1,messages:[{...session.messages[4],text:'第二轮流式内容'}]});
  const buttons=actions({store});
  expect(buttons[0]).not.toContain('disabled');
  expect(buttons[1]).toContain('disabled');
});
