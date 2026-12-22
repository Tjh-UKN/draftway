import {memo,useCallback,useEffect,useId,useImperativeHandle,useLayoutEffect,useRef,useState,type KeyboardEvent,type ReactNode,type Ref,type RefObject} from 'react';
import {ArrowUp,ChevronDown,Clock3,CornerDownRight,GripVertical,Maximize2,Minimize2,Pause,Pencil,Play,Square,SquareSlash,Trash2} from 'lucide-react';
import type {AgentSession} from './core';
import type {ChangeState} from './Sessions';
import {changeQueuedMessage,moveQueuedMessage,pauseChatQueue,resumeChatQueue,type QueuedMessage} from './chat-queue';
import {useSessionFiles} from './SessionFiles';
import type {ChatFile} from './session-files';
import {draftKey} from './session-local-state';
import {insertCommand,matchingCommands,slashRange,type CommandRange,type ComposerCommand} from './composer-commands';
import './session-queue.css';
import './composer-tools.css';

const noFiles:ChatFile[]=[];
const draftLimit=20000;
function readDraft(session:AgentSession){try{return localStorage.getItem(draftKey(session.id))??session.draft;}catch{return session.draft;}}

export interface SessionComposerHandle {quote: (text: string) => void; insert: (text:string) => void}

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
  const [expanded,setExpanded]=useState(false);
  const [queueFolded,setQueueFolded]=useState(false);
  const [command,setCommand]=useState<CommandRange|null>(null);
  const [commandIndex,setCommandIndex]=useState(0);
  const commandsId=useId(), queueId=useId();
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
  const commands=active&&command&&!disabled&&!steerPending?matchingCommands(command.query):[];
  const menuOpen=commands.length>0;
  const expandLabel=expanded?'收起输入框':'展开输入框';
  const [editing,setEditing]=useState<{id:string;wasPaused:boolean}|null>(null);
  const dragging=useRef<string|null>(null);
  const [dropTarget,setDropTarget]=useState<string|null>(null);
  const updateFiles=useCallback((draftFiles:ChatFile[])=>{
    change(state=>({...state,sessions:state.sessions.map(item=>item.id===session.id?{...item,draftFiles}:item)}));
  },[change,session.id]);
  const updateDraft=useCallback((value:string)=>{
    setCommand(null);
    local.current.value=value;local.current.dirty=true;setDraft(value);
    try{localStorage.setItem(draftKey(session.id),value);setDraftError('');}catch{setDraftError('草稿暂存在当前窗口，请勿关闭');}
  },[session.id]);
  const replaceDraft=useCallback((text:string,caret=text.length)=>{
    const element=input.current;
    if(!element||disabled||composing.current||steering.current)return;
    element.focus({preventScroll:true});
    if(text.length>draftLimit){
      setSteerError(`未插入内容，超出 ${draftLimit} 字符上限。请缩短内容后重试。`);
      return;
    }
    historyIndex.current=null;
    setSteerError('');
    if(text===local.current.value){element.setSelectionRange(caret,caret);return;}
    quoteCaret.current=caret;
    updateDraft(text);
  },[disabled,updateDraft]);
  useImperativeHandle(ref,()=>{
    const insert=(text:string)=>{
      const {value}=local.current;
      replaceDraft(value&&text?value+'\n\n'+text:value||text);
    };
    return {insert,quote:text=>insert(text.split(/\r?\n/).map(line=>`> ${line}`).join('\n'))};
  },[replaceDraft]);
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
    if(!local.current.dirty&&session.draft!==local.current.committed){local.current={value:session.draft,committed:session.draft,dirty:false};setCommand(null);setDraft(session.draft);try{localStorage.removeItem(draftKey(session.id));}catch{/* The canonical draft remains in workspace storage. */}}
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
    if(expanded)element.style.removeProperty('height');
    const fit=()=>{
      if(expanded||!element.clientWidth)return;
      const top=element.scrollTop;
      element.style.height='0px';
      element.style.height=`${Math.min(176,Math.max(48,element.scrollHeight))}px`;
      if(top)element.scrollTop=top;
    };
    fit();
    if(quoteCaret.current!==null){
      element.focus({preventScroll:true});
      element.setSelectionRange(quoteCaret.current,quoteCaret.current);
      if(quoteCaret.current===draft.length)element.scrollTop=element.scrollHeight;
      quoteCaret.current=null;
    }
    if(!expanded&&element.parentElement){
      let width=element.clientWidth;
      const observer=new ResizeObserver(()=>{
        if(width!==element.clientWidth){width=element.clientWidth;fit();}
      });
      observer.observe(element.parentElement);
      return ()=>observer.disconnect();
    }
  },[draft,expanded,active]);
  function toggleEditor(){
    setCommand(null);setExpanded(!expanded);
    input.current?.focus({preventScroll:true});
  }
  function chooseCommand(item:ComposerCommand){
    if(!command)return;
    const {text,caret}=insertCommand(local.current.value,command,item);
    setCommand(null);
    replaceDraft(text,caret);
  }
  function commandKey(event:KeyboardEvent<HTMLTextAreaElement>){
    if(!menuOpen)return false;
    if(event.key==='Escape')setCommand(null);
    else if(event.key==='ArrowDown'||event.key==='ArrowUp'){
      const next=(commandIndex+(event.key==='ArrowDown'?1:-1)+commands.length)%commands.length;
      setCommandIndex(next);
      document.getElementById(`${commandsId}-${next}`)?.scrollIntoView({block:'nearest'});
    }else if((event.key==='Enter'||event.key==='Tab')&&!event.shiftKey){
      if(!event.repeat)chooseCommand(commands[commandIndex]);
    }else return false;
    event.preventDefault();event.stopPropagation();
    return true;
  }
  function send(){
    const text=local.current.value;if((busy&&!queueing)||!canSend||(!text.trim()&&!files.length)||composing.current||steering.current)return;
    if(onSend(text,files)===false)return;
    setSteerError('');
    setCommand(null);setExpanded(false);setDraftError('');
    input.current?.focus({preventScroll:true});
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
  return <div className="session-composer isolated-composer" data-expanded={expanded||undefined}>
    {!!messages.length&&<section className="chat-queue" aria-label="消息队列">
      <header>
        <button type="button" className="composer-queue-heading" aria-expanded={!queueFolded} aria-controls={queueId} disabled={!!editing}
          onClick={()=>setQueueFolded(!queueFolded)}><ChevronDown size={13}/>{session.queuePaused?'队列已暂停':'排队中'} · {messages.length} 条</button>
        <button type="button" className="text-button" disabled={!canSend||!!editing||steerPending}
          title={session.queuePaused?(busy?'本轮结束后继续按顺序发送':'继续按顺序发送'):'暂停后续消息，不中断当前执行'}
          onClick={()=>change(state=>(session.queuePaused?resumeChatQueue:pauseChatQueue)(state,session.id))}>
          {session.queuePaused?<><Play size={12}/>继续发送</>:<><Pause size={12}/>暂停队列</>}
        </button>
      </header>
      <ol id={queueId} hidden={queueFolded}>{messages.map((message,index)=><li key={message.id} data-drop-target={dropTarget===message.id||undefined}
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
    {expanded&&<div className="composer-writing-hint"><span>Enter 换行 · {queueing?'点击加入队列':'Ctrl+Enter 发送'}</span><span>{draft.length} / {draftLimit}</span></div>}
    {draftError&&<p className="composer-steer-status" role="alert">{draftError}</p>}
    {steerError&&<p className="composer-steer-status" role="alert">{steerError}</p>}
    {steerPending&&<p className="composer-steer-status" role="status">正在确认插话…</p>}
    {fileControls.dropActive&&<div className="chat-file-drop-target" role="status">松开添加附件</div>}
    {fileControls.chips}
    {fileControls.suggestions}
    {menuOpen&&<div className="composer-commands">
      <header><span>插入指令</span><small>↑↓ 选择 · Tab 插入 · Esc 取消</small></header>
      <div id={commandsId} role="listbox" aria-label="快捷指令">{commands.map((item,index)=>
        <div key={item.id} id={`${commandsId}-${index}`} role="option" aria-selected={index===commandIndex}
          title={item.text} onMouseDown={event=>event.preventDefault()} onClick={()=>chooseCommand(item)}>
          <item.icon size={15} aria-hidden="true"/><span>{item.label}</span><code>/{item.id}</code>
        </div>)}</div>
    </div>}
    <textarea ref={input} {...fileControls.textareaProps} aria-label="会话消息" aria-keyshortcuts="Control+Shift+E Control+Enter Meta+Enter"
      {...(menuOpen?{'aria-autocomplete':'list','aria-controls':commandsId,'aria-activedescendant':`${commandsId}-${commandIndex}`}:undefined)}
      placeholder={queueing&&!expanded?'输入后续消息，Enter 加入队列':queueEnabled?'输入消息，/ 插入指令，@ 引用文件':'输入消息，/ 插入指令'} value={draft} maxLength={draftLimit} disabled={disabled} readOnly={steerPending} rows={2}
      onBlur={()=>{fileControls.onBlur();setCommand(null);flush();}} onCompositionStart={()=>{composing.current=true;}} onCompositionEnd={()=>{composing.current=false;}}
      onSelect={event=>{
        fileControls.textareaProps.onSelect();
        const field=event.currentTarget;
        if(command&&field.value===draft&&(field.selectionEnd!==command.end||field.selectionStart!==command.end))setCommand(null);
      }}
      onPaste={event=>{
        const text=event.clipboardData.getData('text/plain').replace(/\r\n?/g,'\n');
        const {selectionStart,selectionEnd}=event.currentTarget;
        if(draft.length+text.length-(selectionEnd-selectionStart)>draftLimit){
          event.preventDefault();
          setSteerError(`未粘贴，消息最多 ${draftLimit} 个字符。请分段粘贴或添加文件。`);
        }
      }}
      onChange={event=>{
        const {value,selectionStart,selectionEnd}=event.currentTarget;
        historyIndex.current=null;setSteerError('');updateDraft(value);
        if((event.nativeEvent as InputEvent).inputType!=='insertFromPaste'){
          setCommandIndex(0);
          setCommand(slashRange(value,selectionStart,selectionEnd));
        }
      }}
      onKeyDown={event=>{
        if(event.nativeEvent.isComposing||composing.current||event.nativeEvent.keyCode===229)return;
        if(commandKey(event)||fileControls.handleKeyDown(event))return;
        if(((event.metaKey||event.ctrlKey)&&event.shiftKey&&event.key.toLowerCase()==='e')||(expanded&&event.key==='Escape')){
          event.preventDefault();event.stopPropagation();if(!event.repeat)toggleEditor();return;
        }
        if(event.key==='Enter'&&(event.ctrlKey||event.metaKey)&&!event.altKey&&(busy||emptyDraft&&messages.length)){
          event.preventDefault();
          if(event.repeat||steering.current)return;
          const queued=event.shiftKey||emptyDraft?messages[0]:undefined;
          if((event.shiftKey||emptyDraft)&&!queued)return;
          if(onSteer)void steer(queued);
          else if(!busy&&queued)move(queued.id,messages[0].id,true);
          else setSteerError(queueEnabled?'当前轮次暂不能插话，可点击「加入队列」。':'当前轮次暂不能插话。');
          return;
        }
        if(steering.current)return;
        const field=event.currentTarget;
        if(!event.altKey&&!event.ctrlKey&&!event.metaKey&&!event.shiftKey&&
          ((event.key==='ArrowUp'&&field.selectionStart===field.selectionEnd&&(historyIndex.current!==null||!draft))||
           (event.key==='ArrowDown'&&field.selectionStart===field.selectionEnd&&historyIndex.current!==null))&&recall(event.key==='ArrowUp'?-1:1)){event.preventDefault();return;}
        if(event.key==='Enter'&&!event.shiftKey&&(!expanded||event.ctrlKey||event.metaKey)){event.preventDefault();if(!event.repeat)send();}
      }}/>
    <div className="composer-toolbar chat-composer-actions">
      {fileControls.picker}
      <button type="button" className="icon-button composer-command-trigger" disabled={disabled||steerPending} aria-label="快捷指令"
        title="插入快捷指令（/）" aria-haspopup="listbox" aria-expanded={menuOpen} aria-controls={menuOpen?commandsId:undefined}
        onMouseDown={event=>event.preventDefault()} onClick={()=>{
          const field=input.current;if(!field)return;
          field.focus({preventScroll:true});
          if(menuOpen){setCommand(null);return;}
          fileControls.onBlur();
          setCommandIndex(0);
          setCommand({start:field.selectionEnd,end:field.selectionEnd,query:''});
        }}><SquareSlash size={16}/></button>
      {options}<span className="composer-key-hint">{!expanded&&draft.length>draftLimit-1000?`${draft.length} / ${draftLimit}`:''}</span>
      {onSteer&&(!emptyDraft||messages.length>0)&&<span className="composer-steer-hint">Ctrl+Enter 插话</span>}
      <button type="button" className="icon-button composer-expand" disabled={disabled} aria-label={expandLabel} aria-expanded={expanded} title={`${expandLabel}（Ctrl+Shift+E）`}
        onClick={toggleEditor}>{expanded?<Minimize2 size={15}/>:<Maximize2 size={15}/>}</button>
      {queueing&&<button type="button" className="outline-button chat-queue-add" disabled={emptyDraft||!canSend||steerPending} onClick={send}>加入队列</button>}
      {onSteer&&(!emptyDraft||steerPending)&&<button type="button" className="icon-button" title="插话（Ctrl+Enter）" aria-label="插话到当前轮次"
        disabled={!canSend||steerPending||!!editing} onClick={()=>void steer()}><CornerDownRight size={16}/></button>}
      {busy&&<button type="button" className="icon-button stop-button" disabled={disabled||stopping} aria-label="停止生成" title="停止生成" onClick={onStop}><Square size={13} fill="currentColor"/></button>}
      {!busy&&!queueing&&<button type="button" className="send-button" aria-label="发送消息" title={expanded?'发送消息（Ctrl+Enter） · 换行（Enter）':'发送消息（Enter） · 换行（Shift+Enter）'} disabled={emptyDraft||!canSend||steerPending} onClick={send}><ArrowUp size={17}/></button>}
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
