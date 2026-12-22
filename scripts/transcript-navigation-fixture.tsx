import {StrictMode, useState} from 'react';
import {createRoot} from 'react-dom/client';
import {SessionTranscript} from '../src/next/SessionTranscript';
import type {AgentSession, Message} from '../src/next/core';

export function mount(host:HTMLElement,delayed=false) {
  createRoot(host).render(<StrictMode><Fixture delayed={delayed}/></StrictMode>);
}

function Fixture({delayed}:{delayed:boolean}) {
  const [ready,setReady]=useState(!delayed);
  const [messages,setMessages]=useState<Message[]>(()=>Array.from({length:1000},(_,i)=>({
    id:String(i),role:i%2?'assistant':'user',text:i%2?'**答复** '+i:'检查文件 '+i,at:i+1,
  })));
  const [jump,setJump]=useState<{id:string;token:number}>();
  const [result,setResult]=useState('');
  const [open,setOpen]=useState(true);
  const session:AgentSession={id:'navigation',title:'导航测试',workspaceId:'qa',nodeId:null,
    integrationId:delayed?'pi':'demo-agent',nativeRevision:delayed&&ready?1:undefined,
    createdAt:0,messages:ready?messages:[],draft:'',unread:false};
  return <>
    {!ready&&<button onClick={()=>setReady(true)}>读取历史</button>}
    <button onClick={()=>setOpen(!open)}>切换工作区</button>
    <button onClick={()=>setMessages(current=>[...current,{id:String(current.length),role:'user',text:'从队列发出',at:123}])}>队列更新</button>
    <button onClick={()=>setJump({id:'211',token:(jump?.token??0)+1})}>查看来源</button>
    <output>{result}</output>
    {open&&<div className="session-view" style={{width:560,height:580}}>
      <div className="session-context"><span className="session-context-tools"/></div>
      <SessionTranscript session={session} provider="Test" demo={!delayed} visible jump={jump}
        onQuote={text=>setResult('quote:'+text)} onReuse={text=>setResult('reuse:'+text)} onFork={id=>setResult('fork:'+id)}>
        {null}
      </SessionTranscript>
    </div>}
  </>;
}
