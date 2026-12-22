import {useId, useLayoutEffect, useRef, useState, type ReactNode} from 'react';
import {ChevronLeft, ChevronRight, CircleHelp, ShieldAlert} from 'lucide-react';
import type {AgentRequest} from './core';
import {HighlightedCode} from '../HighlightedCode';

interface Question {
  id: string;
  question: string;
  isSecret?: boolean;
  options?: {label: string; description?: string}[];
}

export function SessionRequest({request, onRespond}: {request: AgentRequest; onRespond: (answer: unknown) => Promise<void>}) {
  const heading = useId();
  const submitting = useRef(false);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  function respond(answer: unknown) {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    void onRespond(answer).catch(error => {
      submitting.current = false;
      setBusy(false);
      setError(String(error));
    });
  }
  const approval = request.kind === 'approval';
  const elicitation = request.kind === 'elicitation';
  const label = approval ? '需要授权' : elicitation ? '工具请求' : '需要你的输入';
  const Icon = approval ? ShieldAlert : CircleHelp;
  let content: ReactNode;
  if (approval) {
    const command = typeof request.payload.command === 'string' ? request.payload.command : '';
    const cwd = typeof request.payload.cwd === 'string' ? request.payload.cwd : '';
    const path = typeof request.payload.path === 'string' ? request.payload.path : '';
    const detail = typeof request.payload.detail === 'string' ? request.payload.detail : '';
    content = <>
      {request.title!==command&&<p>{request.title}</p>}
      {command&&<pre><HighlightedCode source={command} language={/\b(?:powershell|pwsh)(?:\.exe)?\b/i.test(command)?'powershell':'bash'}/></pre>}
      {path&&<pre aria-label="文件路径">{path}</pre>}
      {detail&&<pre>{detail}</pre>}
      {cwd&&<small className="request-directory" title={cwd}>{cwd}</small>}
      <div className="agent-request-actions">
        <button type="button" className="outline-button" disabled={busy} onClick={()=>respond({decision:'decline'})}>拒绝</button>
        <button type="button" className="primary-button" disabled={busy} onClick={()=>respond({decision:'accept'})}>允许本次</button>
      </div>
    </>;
  } else if (elicitation) {
    content = <Elicitation request={request} busy={busy} respond={respond}/>;
  } else if (request.kind === 'input') {
    const questions = (Array.isArray(request.payload.questions) ? request.payload.questions : []) as Question[];
    content = questions.length ? <Questions questions={questions} busy={busy} respond={respond}/> : <p>{request.title}</p>;
  } else {
    content = <p>当前交互需要在执行器里完成。也可以停止本轮。</p>;
  }
  return <section className={`agent-request interactive-request request-${request.kind}`} aria-labelledby={heading} aria-busy={busy}>
    <header><Icon size={15} aria-hidden="true"/><strong id={heading}>{label}</strong></header>
    {content}
    {error&&<p className="agent-error" role="alert">{error}</p>}
  </section>;
}

function Questions({questions,busy,respond}:{questions:Question[];busy:boolean;respond:(answer:unknown)=>void}) {
  const [answers,setAnswers]=useState<Record<string,string>>({});
  const [step,setStep]=useState(0);
  const question=questions[step];
  const last=step===questions.length-1;
  const value=answers[question.id]??'';
  const options=question.options??[];
  const input=useRef<HTMLInputElement>(null);
  const choices=useRef<HTMLDivElement>(null);
  const focusStep=useRef(false);
  const title=useId();
  useLayoutEffect(()=>{
    if(focusStep.current){(choices.current??input.current)?.focus();focusStep.current=false;}
  },[step]);
  function go(next:number){focusStep.current=true;setStep(next);}
  function choose(answer:string){
    setAnswers(previous=>({...previous,[question.id]:answer}));
    if(!last)go(step+1);
  }
  function submit(){
    if(!value.trim()||busy)return;
    if(!last){go(step+1);return;}
    if(questions.some(item=>!answers[item.id]?.trim()))return;
    respond({answers:Object.fromEntries(questions.map(item=>[item.id,{answers:[answers[item.id]]}]))});
  }
  return <form className="request-question" onSubmit={event=>{event.preventDefault();submit();}} onKeyDown={event=>{
    if(busy||event.altKey||event.ctrlKey||event.metaKey||event.shiftKey||event.nativeEvent.isComposing||event.keyCode===229||
       (event.target as HTMLElement).matches('input,textarea,select,[contenteditable]'))return;
    if(event.key==='Enter'&&value&&choices.current?.contains(event.target as Node)){event.preventDefault();submit();return;}
    if(!/^\d$/.test(event.key))return;
    const option=options[Number(event.key)-1];
    if(option){event.preventDefault();choose(option.label);}
  }}>
    <div className="request-question-heading"><strong id={title}>{question.question}</strong>
      {questions.length>1&&<small aria-label="问题进度">{step+1} / {questions.length}</small>}
    </div>
    {!!options.length&&<div ref={choices} role="group" aria-labelledby={title} className="request-options" tabIndex={0}>
      {options.map((option,index)=><button type="button" key={option.label} aria-pressed={value===option.label} disabled={busy} onClick={()=>choose(option.label)}>
        <kbd>{index+1}</kbd><span>{option.label}{option.description&&<small>{option.description}</small>}</span>
      </button>)}
    </div>}
    <div className="request-answer">
      <input key={question.id} ref={input} type={question.isSecret?'password':'text'} aria-label={`回答：${question.question}`}
        placeholder={options.length?'或输入自己的答案…':'输入答案…'} value={value} disabled={busy}
        autoComplete="off" onChange={event=>setAnswers(previous=>({...previous,[question.id]:event.target.value}))}/>
      {step>0&&<button type="button" className="icon-button" title="上一题" aria-label="上一题" disabled={busy} onClick={()=>go(step-1)}><ChevronLeft size={16}/></button>}
      <button className="primary-button" disabled={!value.trim()||busy}>{last?'提交':'下一题'}{!last&&<ChevronRight size={15}/>}</button>
    </div>
  </form>;
}

function Elicitation({request,busy,respond}:{request:AgentRequest;busy:boolean;respond:(answer:unknown)=>void}) {
  const [content,setContent]=useState<Record<string,unknown>>({});
  const schema=request.payload.requestedSchema as {properties?:Record<string,{type?:string;title?:string;enum?:string[]}>;required?:string[]}|undefined;
  const fields=Object.entries(schema?.properties??{});
  const supported=fields.every(([,field])=>['string','boolean','number','integer'].includes(field.type??''));
  function set(key:string,value:unknown){
    setContent(previous=>({...previous,[key]:value}));
  }
  return <><p>{request.title}</p><form onSubmit={event=>{
    event.preventDefault();
    if(!supported||busy)return;
    const values=Object.fromEntries(fields.map(([key,field])=>[key,field.type==='boolean'?(content[key]??false):content[key]]).filter(([,value])=>value!==undefined));
    respond({action:'accept',content:values});
  }}>
    {supported&&fields.map(([key,field])=><label className="field" key={key}>{field.title||key}
      {field.type==='boolean'?<input type="checkbox" checked={!!content[key]} disabled={busy} onChange={event=>set(key,event.target.checked)}/>:
       field.enum?<select required={schema?.required?.includes(key)} value={String(content[key]??'')} disabled={busy} onChange={event=>set(key,event.target.value||undefined)}>
         <option value="">请选择</option>{field.enum.map(option=><option key={option}>{option}</option>)}
       </select>:<input type={field.type==='string'?'text':'number'} step={field.type==='integer'?'1':'any'} required={schema?.required?.includes(key)} disabled={busy}
         onChange={event=>set(key,field.type==='string'?event.target.value:event.target.value?Number(event.target.value):undefined)}/>}
    </label>)}
    {!supported&&<p>此表单格式暂不支持。</p>}
    <div className="agent-request-actions">
      <button type="button" className="outline-button" disabled={busy} onClick={()=>respond({action:'decline',content:null})}>拒绝</button>
      <button className="primary-button" disabled={!supported||busy}>允许本次</button>
    </div>
  </form></>;
}
