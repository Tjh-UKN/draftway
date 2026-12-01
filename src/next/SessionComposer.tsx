import {memo,useCallback,useEffect,useImperativeHandle,useLayoutEffect,useRef,useState,type ReactNode,type Ref,type RefObject} from 'react';
import {ArrowUp,Clock3,CornerDownRight,GripVertical,Pencil,Play,Square,Trash2} from 'lucide-react';
import type {AgentSession} from './core';
import type {ChangeState} from './Sessions';
import {changeQueuedMessage,moveQueuedMessage,pauseChatQueue,resumeChatQueue,type QueuedMessage} from './chat-queue';
import {useSessionFiles} from './SessionFiles';
import type {ChatFile} from './session-files';
import './session-queue.css';

const draftKey=(id:string)=>`northstar-session-draft:${id}`;
const noFiles:ChatFile[]=[];
const draftLimit=20000;
function readDraft(session:AgentSession){try{return localStorage.getItem(draftKey(session.id))??session.draft;}catch{return session.draft;}}

export interface SessionComposerHandle {quote: (text: string) => void}

export const SessionComposer=memo(function SessionComposer({ref,session,change,active,busy,stopping,disabled,canSend,onSend,onStop,onSteer,options,queueEnabled=false,request,dropSurface}:{
  ref?:Ref<SessionComposerHandle>;
  session:AgentSession;change:ChangeState;active:boolean;busy:boolean;stopping:boolean;
  disabled:boolean;canSend:boolean;onSend:(text:string,files:ChatFile[])=>boolean|void;onStop:()=>void;
  onSteer?:(text:string,files:ChatFile[],queued?:QueuedMessage)=>Promise<void>;
  options?:ReactNode;
  queueEnabled?:boolean;
  request?:ReactNode;
  dropSurface?:RefObject<HTMLDivElement|null>;
}){
  const [draft,setDraft]=useState(()=>readDraft(session));
  const [draftError,setDraftError]=useState('');
  const [steerError,setSteerError]=useState('');
  const [steerPending,setSteerPending]=useState(false);
  const steering=useRef(false);
  const local=useRef({value:draft,committed:session.draft,dirty:draft!==session.draft});
  const input=useRef<HTMLTextAreaElement>(null),composing=useRef(false);
  const historyIndex=useRef<number|null>(null);
  const quoteCaret=useRef<number|null>(null);
  const files=session.draftFiles??noFiles;
  const messages=session.queuedMessages??[];
  const queueing=queueEnabled&&(busy||messages.length>0);
  const emptyDraft=!draft.trim()&&!files.length;
  const [editing,setEditing]=useState<{id:string;wasPaused:boolean}|null>(null);
  const dragging=useRef<string|null>(null);
  const [dropTarget,setDropTarget]=useState<string|null>(null);
  const updateFiles=useCallback((draftFiles:ChatFile[])=>{
    change(state=>({...state,sessions:state.sessions.map(item=>item.id===session.id?{...item,draftFiles}:item)}));
  },[change,session.id]);
  const updateDraft=useCallback((value:string)=>{
    local.current.value=value;local.current.dirty=true;setDraft(value);
    try{localStorage.setItem(draftKey(session.id),value);setDraftError('');}catch{setDraftError('草稿暂存在当前窗口，请勿关闭');}
  },[session.id]);
  useImperativeHandle(ref,()=>({quote(text){
    const element=input.current;
    if(!element||disabled||composing.current||steering.current)return;
    const {value}=local.current;
    const start=value.length;
    const available=draftLimit-start-(start?2:0);
    if(available<=2){element.focus();return;}
    const quoted=text.slice(0,available).split(/\r?\n/).map(line=>`> ${line}`).join('\n').slice(0,available);
    const next=(value?value+'\n\n':'')+quoted;
    historyIndex.current=null;
    quoteCaret.current=next.length;
    updateDraft(next);
  }}),[disabled,updateDraft]);
  const fileControls=useSessionFiles({id:session.id,enabled:active&&!disabled&&queueEnabled&&canSend&&!steerPending,files,onChangeFiles:updateFiles,value:draft,onChangeValue:updateDraft,input,dropSurface});
  const flush=useCallback(()=>{
    if(!local.current.dirty)return;
    const value=local.current.value;local.current.committed=value;local.current.dirty=false;
    change(state=>{
      const target=state.sessions.find(s=>s.id===session.id);
      return !target||target.draft===value?state:{...state,sessions:state.sessions.map(s=>s.id===session.id?{...s,draft:value}:s)};
    });
  },[change,session.id]);
  useEffect(()=>{
    if(!local.current.dirty&&session.draft!==local.current.committed){local.current={value:session.draft,committed:session.draft,dirty:false};setDraft(session.draft);try{localStorage.removeItem(draftKey(session.id));}catch{/* The canonical draft remains in workspace storage. */}}
  },[session.draft]);
  useEffect(()=>{if(!local.current.dirty)return;const timer=setTimeout(flush,180);return()=>clearTimeout(timer);},[draft,flush]);
  useEffect(()=>{
    const visibility=()=>{if(document.visibilityState==='hidden')flush();};
    window.addEventListener('pagehide',flush);document.addEventListener('visibilitychange',visibility);
    return()=>{window.removeEventListener('pagehide',flush);document.removeEventListener('visibilitychange',visibility);flush();};
  },[flush]);
  useEffect(()=>{if(active&&!(document.activeElement as HTMLElement|null)?.closest('[role="tablist"]'))input.current?.focus();else if(!active)flush();},[active,flush]);
  useLayoutEffect(()=>{
    const element=input.current;
    if(!element)return;
    element.style.height='0px';
    element.style.height=`${Math.min(176,Math.max(48,element.scrollHeight))}px`;
    if(quoteCaret.current!==null){element.focus();element.setSelectionRange(quoteCaret.current,quoteCaret.current);quoteCaret.current=null;}
  },[draft]);
  function send(){
    const text=local.current.value;if((busy&&!queueing)||!canSend||(!text.trim()&&!files.length)||composing.current||steering.current)return;
    if(onSend(text,files)===false)return;
    setSteerError('');
    historyIndex.current=null;
    local.current={value:'',committed:'',dirty:false};setDraft('');try{localStorage.removeItem(draftKey(session.id));}catch{/* Workspace and provider records remain authoritative. */}
  }
  async function steer(queued?:QueuedMessage){
    if(!onSteer||steering.current||editing||!canSend||composing.current)return;
    const text=queued?.text??local.current.value;
    const attachments=queued?queued.files??noFiles:files;
    if(!text.trim()&&!attachments.length)return;
    steering.current=true;
    setSteerError('');
    setSteerPending(true);
    try{
      await onSteer(text,attachments,queued);
      if(!queued){
        historyIndex.current=null;
        if(local.current.value===text){updateDraft('');flush();}
        if(attachments.length)updateFiles([]);
      }
    }catch(error){
      setSteerError(`${queued?'插话未确认。':'插话未确认，原草稿仍在。'} ${error instanceof Error?error.message:String(error)}`);
    }finally{
      steering.current=false;
      setSteerPending(false);
    }
  }
  function recall(direction:-1|1){
    const current=historyIndex.current;
    if(current===null&&(direction===1||local.current.value))return false;
    const prompts=session.messages.filter(message=>message.role==='user'&&message.text).map(message=>message.text);
    if(!prompts.length)return false;
    const index=Math.min(prompts.length,Math.max(0,(current??prompts.length)+direction));
    historyIndex.current=index===prompts.length?null:index;
    const next=prompts[index]?.slice(0,draftLimit)??'';
    quoteCaret.current=next.length;
    updateDraft(next);
    return true;
  }
  function finishEdit(message:QueuedMessage,text?:string,draftFiles?:ChatFile[]){
    const resume=!editing?.wasPaused;
    change(state=>{
      const next=text===undefined?state:changeQueuedMessage(state,session.id,message.id,text,draftFiles);
      const run=[...next.runs].reverse().find(run=>run.sessionId===session.id);
      return resume&&(run?.state==='running'||run?.state==='needs_input'||run?.state==='succeeded')?resumeChatQueue(next,session.id):next;
    });
    setEditing(null);
  }
  function move(messageId:string,targetId:string,sendNow=false){
    if(canSend&&!editing&&!steering.current)change(state=>moveQueuedMessage(state,session.id,messageId,targetId,sendNow));
  }
  return <div className="session-composer isolated-composer">
    {!!messages.length&&<section className="chat-queue" aria-label="消息队列">
      <header><span role="status">{session.queuePaused?'队列已暂停':'排队中'} · {messages.length} 条</span>
        {session.queuePaused&&<button type="button" className="text-button" disabled={!canSend||busy||!!editing||steerPending} onClick={()=>change(state=>resumeChatQueue(state,session.id))}>继续发送</button>}
      </header>
      <ol>{messages.map((message,index)=><li key={message.id} data-drop-target={dropTarget===message.id||undefined}
        onDragOver={event=>{if(dragging.current&&dragging.current!==message.id){event.preventDefault();event.dataTransfer.dropEffect='move';setDropTarget(message.id);}}}
        onDrop={event=>{if(dragging.current){event.preventDefault();move(dragging.current,message.id);}dragging.current=null;setDropTarget(null);}}>
        {editing?.id===message.id?<QueuedEditor id={session.id} message={message} enabled={canSend&&active} onFinish={(text,files)=>finishEdit(message,text,files)}/>:<>
          <button type="button" className="queue-grip" draggable={canSend&&!editing&&!steerPending&&messages.length>1}
            aria-label="移动排队消息" title="拖动，或按 ↑ / ↓ 调整顺序" disabled={!canSend||!!editing||steerPending||messages.length<2}
            onDragStart={event=>{dragging.current=message.id;event.dataTransfer.setData('text/plain',message.id);event.dataTransfer.effectAllowed='move';}}
            onDragEnd={()=>{dragging.current=null;setDropTarget(null);}}
            onKeyDown={event=>{const target=messages[index+(event.key==='ArrowUp'?-1:event.key==='ArrowDown'?1:0)];if(target&&target!==message){event.preventDefault();move(message.id,target.id);}}}><GripVertical size={14}/></button>
          <Clock3 size={13} className="queue-clock" aria-hidden="true"/>
          <span className="chat-queue-preview" title={message.text}>{message.text}{message.files?.length ? <small>{message.files.map(file=>file.name).join('、')}</small>:null}</span>
          {onSteer&&<button type="button" className="queue-action" title="插入当前轮次" aria-label="把这条排队消息插入当前轮次" disabled={!canSend||!!editing||steerPending} onClick={()=>void steer(message)}><CornerDownRight size={14}/></button>}
          {!busy&&<button type="button" className="queue-action" title="发送这条消息" aria-label="发送这条排队消息" disabled={!canSend||!!editing||steerPending} onClick={()=>move(message.id,messages[0].id,true)}><Play size={13}/></button>}
          <button type="button" className="queue-action" title="编辑排队消息" aria-label="编辑排队消息" disabled={!canSend||!!editing||steerPending} onClick={()=>{change(state=>pauseChatQueue(state,session.id));setEditing({id:message.id,wasPaused:!!session.queuePaused});}}><Pencil size={13}/></button>
          <button type="button" className="queue-action" title="移除排队消息" aria-label="移除排队消息" disabled={!canSend||!!editing||steerPending} onClick={()=>change(state=>changeQueuedMessage(state,session.id,message.id))}><Trash2 size={13}/></button>
        </>}
      </li>)}</ol>
    </section>}
    {request&&<div className="composer-request">{request}</div>}
    <div className="composer-surface">
    {steerError&&<p className="composer-steer-status" role="alert">{steerError}</p>}
    {steerPending&&<p className="composer-steer-status" role="status">正在确认插话…</p>}
    {fileControls.dropActive&&<div className="chat-file-drop-target" role="status">松开添加附件</div>}
    {fileControls.chips}
    {fileControls.suggestions}
    <textarea ref={input} {...fileControls.textareaProps} aria-label="会话消息" aria-keyshortcuts={onSteer?'Control+Enter Control+Shift+Enter Meta+Enter Meta+Shift+Enter':undefined}
      placeholder={queueing?'输入后续消息…':'输入消息…'} value={draft} maxLength={draftLimit} disabled={disabled} readOnly={steerPending} rows={2}
      onBlur={()=>{fileControls.onBlur();flush();}} onCompositionStart={()=>{composing.current=true;}} onCompositionEnd={()=>{composing.current=false;}}
      onChange={event=>{historyIndex.current=null;setSteerError('');updateDraft(event.target.value);}}
      onKeyDown={event=>{
        if(event.nativeEvent.isComposing||composing.current||event.nativeEvent.keyCode===229)return;
        if(event.key==='Enter'&&(event.ctrlKey||event.metaKey)&&!event.altKey&&(busy||emptyDraft&&messages.length)){
          event.preventDefault();
          if(event.repeat||steering.current)return;
          const queued=event.shiftKey||emptyDraft?messages[0]:undefined;
          if((event.shiftKey||emptyDraft)&&!queued)return;
          if(onSteer)void steer(queued);
          else if(!busy&&queued)move(queued.id,messages[0].id,true);
          else setSteerError('当前轮次暂不能插话。按 Enter 可加入队列。');
          return;
        }
        if(steering.current||fileControls.handleKeyDown(event))return;
        const field=event.currentTarget;
        if(!event.altKey&&!event.ctrlKey&&!event.metaKey&&!event.shiftKey&&
          ((event.key==='ArrowUp'&&field.selectionStart===field.selectionEnd&&(historyIndex.current!==null||!draft))||
           (event.key==='ArrowDown'&&field.selectionStart===field.selectionEnd&&historyIndex.current!==null))&&recall(event.key==='ArrowUp'?-1:1)){event.preventDefault();return;}
        if(event.key==='Enter'&&!event.shiftKey){event.preventDefault();send();}
      }}/>
    <div className="composer-toolbar chat-composer-actions">{fileControls.picker}{options}<span className="composer-key-hint" role={draftError?'alert':undefined}>{draftError}</span>
      {queueing&&<button type="button" className="outline-button chat-queue-add" disabled={emptyDraft||!canSend||steerPending} onClick={send}>加入队列</button>}
      {onSteer&&(!emptyDraft||steerPending)&&<button type="button" className="icon-button" title="插话（Ctrl+Enter）" aria-label="插话到当前轮次"
        disabled={!canSend||steerPending||!!editing} onClick={()=>void steer()}><CornerDownRight size={16}/></button>}
      {busy&&<button type="button" className="icon-button stop-button" disabled={disabled||stopping} aria-label="停止生成" title="停止生成" onClick={onStop}><Square size={13} fill="currentColor"/></button>}
      {!busy&&!queueing&&<button type="button" className="send-button" aria-label="发送消息" title="发送消息（Enter） · 换行（Shift+Enter）" disabled={emptyDraft||!canSend||steerPending} onClick={send}><ArrowUp size={17}/></button>}
    </div>
    </div>
  </div>;
});

function QueuedEditor({id,message,enabled,onFinish}:{
  id:string;message:QueuedMessage;enabled:boolean;onFinish:(text?:string,files?:ChatFile[])=>void;
}){
  const [text,setText]=useState(message.text);
  const [files,setFiles]=useState(message.files??noFiles);
  const input=useRef<HTMLTextAreaElement>(null);
  const controls=useSessionFiles({id,enabled,files,onChangeFiles:setFiles,value:text,onChangeValue:setText,input});
  const valid=enabled&&(!!text.trim()||!!files.length);
  return <div className="queue-editor">{controls.chips}{controls.suggestions}
    <textarea ref={input} {...controls.textareaProps} aria-label="编辑排队消息" rows={3} maxLength={draftLimit} autoFocus value={text}
      onChange={event=>setText(event.target.value)} onBlur={controls.onBlur} onKeyDown={event=>{
        if(event.nativeEvent.isComposing||event.keyCode===229||controls.handleKeyDown(event))return;
        if(event.key==='Escape'){event.preventDefault();event.stopPropagation();onFinish();}
        if(event.key==='Enter'&&!event.shiftKey){event.preventDefault();if(valid)onFinish(text,files);}
      }}/>
    <div className="queue-editor-actions">{controls.picker}
      <button type="button" className="text-button" onClick={()=>onFinish()}>取消</button>
      <button type="button" className="primary-button" disabled={!valid} onClick={()=>onFinish(text,files)}>保存</button>
    </div>
  </div>;
}
