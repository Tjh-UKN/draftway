import {describe,expect,it} from 'vitest';
import {ciLabel,filtered,needsAction,progress,sessionIndex,sessionKey,type Pull} from './model';
import {initialWorkbench,parseWorkbench,type AgentSession,type Notice} from '../../next/core';
import {mergeBackground} from '../../next/background-state';

const p:Pull={platform:'GitCode',repo:'a/b',number:7,title:'example',state:'open',url:'https://gitcode.com/a/b/merge_requests/7',
  head:'abc',branch:'patch',base:'main',updated:'2026-12-01',draft:false,additions:1,deletions:2,files:null,comments:0,
  ci:'失败',checks:[{verified:false,name:'ci',url:'',status:'失败'}],progress:'待维护者合入',labels:[],gates:[],warning:[],total:1};
describe('PR monitor',()=>{
  it('separates unverified workflow results from current failures',()=>{
    expect(ciLabel(p)).toBe('最近失败 *');
    expect(needsAction(p)).toBe(false);
    const verified={...p,checks:[{...p.checks[0],verified:true}]};
    expect(needsAction(verified)).toBe(true);
    expect(needsAction({...verified,state:'closed'})).toBe(false);
    expect(progress({...p,labels:['needs-issue']})).toBe('需关联 Issue');
    expect(filtered([p,verified],'action','GitCode','a/b','失败','#7')).toEqual([verified]);
    expect(filtered([p],'open','GitHub','','','')).toHaveLength(0);
  });
  it('matches both GitCode URL forms without mixing numbers, repositories or hosts',()=>{
    const sessions=['https://gitcode.com/a/b/pull/7','https://gitcode.com/a/b/merge_requests/7/files',
      'https://github.com/a/b/pull/7','https://gitcode.com/a/b/pull/77','https://gitcode.com/a/c/pull/7']
      .map((text,i)=>({id:String(i),messages:[{id:'m',text}]} as AgentSession));
    expect([...sessionIndex(sessions).get(sessionKey(p))!.keys()]).toEqual(['0','1']);
  });
  it('round trips global notifications across workspaces and preserves read state',()=>{
    const n:Notice={id:'pr-1',title:'合入',at:1,workspaceId:'',read:false,target:{kind:'pull',url:p.url}};
    const snapshot={revision:1,error:null,reviews:{},notices:[n]};
    const s=mergeBackground(initialWorkbench(),snapshot);
    s.notices[0].read=true;
    expect(parseWorkbench(mergeBackground(s,snapshot)).notices).toEqual([{...n,read:true}]);
    expect(()=>parseWorkbench({...s,notices:[{...n,target:{kind:'pull',url:'file:///tmp'}}]})).toThrow();
  });
});
