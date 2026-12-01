import {useState} from 'react';
import {createRoot} from 'react-dom/client';
import {AgentComposerOptions} from '../src/next/AgentComposerOptions';
import {SessionComposer} from '../src/next/SessionComposer';
import {SessionRequest} from '../src/next/SessionRequest';
import {changeQueuedMessage} from '../src/next/chat-queue';
import {createSession, initialWorkbench, type AgentRequest} from '../src/next/core';

const state = createSession(initialWorkbench(),'design',null,'qa-native-controls',1);
state.sessions[0].queuePaused = true;
state.sessions[0].queuedMessages = [{id:'first',text:'先检查文档'}, {id:'second',text:'继续整理结果'}];
const request: AgentRequest = {
  id:'sample-input',kind:'input',title:'询问',sourceId:null,
  payload:{questions:[
    {id:'format',question:'使用什么格式？',options:[{label:'文本'},{label:'表格'}]},
    {id:'scope',question:'包含哪些结果？',options:[{label:'所有结果'},{label:'当前结果'}]},
  ]},
};
const models = Array.from({length:8}, (_,index)=>({
  id:`qa-${index}`,model:`qa-${index}`,displayName:`测试模型 ${index}`,isDefault:index===0,
  defaultReasoningEffort:'low',supportedReasoningEfforts:[{reasoningEffort:'low',description:'快速'},{reasoningEffort:'high',description:'深入'}],
}));

export function mount(container: HTMLElement){
  createRoot(container).render(<Fixture/>);
}

function Fixture(){
  const [current,change]=useState(state);
  const [model,setModel]=useState<string>();
  const [effort,setEffort]=useState<string>();
  const [answer,setAnswer]=useState('');
  const [attempt,setAttempt]=useState(0);
  const [steered,setSteered]=useState('');
  return <div className="session-view">
    <SessionComposer session={current.sessions[0]} change={change} active busy stopping={false} disabled={false} canSend onSend={()=>false}
      onStop={()=>{}} onSteer={async(text,_files,queued)=>{
        if(text==='插话会失败')throw Error('模拟轮次已结束');
        setSteered(text);
        if(queued)change(current=>changeQueuedMessage(current,'qa-native-controls',queued.id));
      }} queueEnabled request={!answer&&<SessionRequest request={request} onRespond={async value=>{
        setAttempt(attempt+1);
        if(!attempt)throw Error('验证重试');
        setAnswer(JSON.stringify(value));
      }}/>} options={<AgentComposerOptions provider="Codex" options={{models,model:'qa-0',effort:'low'}}
        model={model} effort={effort} disabled={false} onRetry={()=>{}} onSelect={(nextModel,nextEffort)=>{setModel(nextModel);setEffort(nextEffort);}}/>}/>
    <output aria-label="测试回答">{answer}</output>
    <output aria-label="插话回执">{steered}</output>
  </div>;
}
