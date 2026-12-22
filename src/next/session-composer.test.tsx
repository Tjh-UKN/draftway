import {expect,it} from 'vitest';
import {renderToStaticMarkup} from 'react-dom/server';
import {SessionComposer} from './SessionComposer';
import {AgentComposerOptions} from './AgentComposerOptions';
import {createSession,initialWorkbench} from './core';
import type {AgentModelOptions} from './NativeAgents';

it('stopping a turn cannot turn the clicked button into a native form submission',()=>{
  const state=createSession(initialWorkbench(),'design',null,'chat',1);
  for(const busy of [true,false]){
    const html=renderToStaticMarkup(<SessionComposer session={state.sessions[0]} change={()=>{}} active={false} busy={busy} stopping={false} disabled={false} canSend onSend={()=>{}} onStop={()=>{}}/>);
    const buttons=html.match(/<button\b[^>]*>/g)||[];
    expect(buttons.filter(button=>/aria-label="(发送消息|停止生成)"/.test(button))).toHaveLength(1);
    expect(html).toContain(`aria-label="${busy?'停止生成':'发送消息'}"`);
    expect(html).toContain('aria-label="展开输入框"');
    expect(html).toContain('aria-label="快捷指令"');
    expect(buttons.every(button=>button.includes('type="button"'))).toBe(true);
  }
});

it('keeps the queue controllable without interrupting an active turn',()=>{
  const state=createSession(initialWorkbench(),'design',null,'chat',1);
  for(const queuePaused of [false,true]){
    const session={...state.sessions[0],queuedMessages:[{id:'queued',text:'下一轮'}],queuePaused};
    const html=renderToStaticMarkup(<SessionComposer session={session} change={()=>{}} active busy stopping={false}
      disabled={false} canSend queueEnabled onSend={()=>{}} onStop={()=>{}}/>);
    expect(html).toContain(queuePaused?'继续发送':'暂停队列');
    expect(html).toContain('aria-label="停止生成"');
    expect(html).toContain('下一轮');
  }
});

it('keeps Stop separate from queueing and allows a file-only draft',()=>{
  const state=createSession(initialWorkbench(),'design',null,'chat',1);
  const session={...state.sessions[0],draftFiles:[{kind:'attachment' as const,path:'C:/QA/photo.png',name:'photo.png'}]};
  const html=renderToStaticMarkup(<SessionComposer session={session} change={()=>{}} active={false} busy stopping={false}
    disabled={false} canSend queueEnabled onSend={()=>{}} onStop={()=>{}}/>);
  expect(html).toMatch(/<button type="button" class="outline-button chat-queue-add">加入队列<\/button>/);
  expect(html).toMatch(/<button type="button" class="icon-button stop-button" aria-label="停止生成"/);
});

it('displays the effective Codex settings and the efforts available for that model', () => {
  const options: AgentModelOptions = {
    model: 'model-a', effort: 'low',
    models: [
      {id:'model-a',model:'model-a',displayName:'Model A',isDefault:true,defaultReasoningEffort:'low',
        supportedReasoningEfforts:[{reasoningEffort:'low',description:'Fast'}]},
      {id:'model-b',model:'model-b',displayName:'Model B',isDefault:false,defaultReasoningEffort:'high',
        supportedReasoningEfforts:[{reasoningEffort:'medium',description:'Balanced'},{reasoningEffort:'high',description:'Deep'}]},
      {id:'model-c',model:'model-c',displayName:'Model C',isDefault:false,defaultReasoningEffort:'none',supportedReasoningEfforts:[]},
    ],
  };
  const html = renderToStaticMarkup(<AgentComposerOptions provider="Codex" options={options} effectiveModel="model-b"
    effectiveEffort="high" disabled={false} onSelect={()=>{}} onRetry={()=>{}}/>);
  expect(html).toContain('aria-label="模型：Model B"');
  expect(html).toContain('aria-label="推理强度：高"');
  const switched = renderToStaticMarkup(<AgentComposerOptions provider="Codex" options={options} model="model-c" effectiveModel="model-b"
    effectiveEffort="high" disabled={false} onSelect={()=>{}} onRetry={()=>{}}/>);
  expect(switched).toContain('aria-label="模型：Model C"');
  expect(switched).not.toContain('aria-label="推理强度');
});
