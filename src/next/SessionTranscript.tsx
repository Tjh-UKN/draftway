import {memo,useCallback,useEffect,useLayoutEffect,useMemo,useRef,useState,useSyncExternalStore,type ReactNode} from 'react';
import {createPortal} from 'react-dom';
import {ArrowDown,Bookmark,BookmarkCheck,ChevronDown,ChevronRight,ChevronUp,FileText,GitBranch,List,Paperclip,Quote,Search,TextCursorInput,X} from 'lucide-react';
import {observeElementRect,useVirtualizer,type Rect,type Virtualizer} from '@tanstack/react-virtual';
import MarkdownView from '../MarkdownView';
import type {AgentSession,Message,Run} from './core';
import {activityByMessage,transcriptPrompts,type SessionTranscripts} from './session-transcript';
import {TranscriptActivities} from './RunActivity';
import CopyButton from '../CopyButton';
import {createTranscriptSearch,matchingTextRange,transcriptSearchPattern,type TranscriptMatch} from './session-search';
import {foldedKey} from './session-local-state';
import {captureReading,loadReading,positions,saveReading,watchReading} from './reading-anchor';
import './session-transcript.css';

const messageClock = new Intl.DateTimeFormat('zh-CN', {hour:'2-digit',minute:'2-digit',hour12:false});
type KeepMessage = (message:Message, excerpt?:string)=>void;
type SelectionTools = {messageId:string; text:string; x:number; y:number; width:number};

function promptTitle(message:Message) {
  return (message.text.trim() || message.files?.map(file => file.name).join('、') || '消息').slice(0,120);
}

function selectedReply(node:Node|null) {
  const element=node instanceof Element?node:node?.parentElement;
  return element?.closest('.message-assistant > .markdown-content')?.parentElement;
}

function TurnDirectory({turns,current,onJump,onClose}:{
  turns:Message[];current?:string;onJump:(id:string)=>void;onClose:()=>void;
}) {
  const [filter,setFilter]=useState('');
  const [cursor,setCursor]=useState(current);
  const list=useRef<HTMLDivElement>(null);
  const results=useMemo(()=>{
    const words=filter.trim().toLocaleLowerCase().split(/\s+/);
    return turns.map((message,i)=>({message,number:i+1})).filter(({message})=>{
      if(!filter.trim())return true;
      const text=[message.text,...(message.files??[]).map(file=>file.name)].join(' ').toLocaleLowerCase();
      return words.every(word=>text.includes(word));
    });
  },[turns,filter]);
  const index=Math.max(0,results.findIndex(item=>item.message.id===cursor));
  const directory=useVirtualizer({
    count:results.length,getScrollElement:()=>list.current,estimateSize:()=>32,overscan:3,
  });
  useLayoutEffect(()=>{
    if(results.length)directory.scrollToIndex(index,{align:cursor===current?'center':'auto'});
  },[index,filter,directory,results.length,cursor,current]);
  return <section className="turn-directory" aria-label="轮次目录">
    <header><Search size={14} aria-hidden="true"/>
      <input autoFocus aria-label="筛选历史指令" placeholder="筛选历史指令" value={filter}
        onChange={event=>{setFilter(event.target.value);setCursor(undefined);}}
        onKeyDown={event=>{
          if(!results.length||event.nativeEvent.isComposing||event.keyCode===229)return;
          if(event.key==='Enter'){event.preventDefault();onJump(results[index].message.id);}
          if(event.key==='ArrowDown'||event.key==='ArrowUp'){
            event.preventDefault();
            setCursor(results[(index+(event.key==='ArrowUp'?-1:1)+results.length)%results.length].message.id);
          }
        }}/>
      <small>{filter?results.length+' / ':''}{turns.length} 轮</small>
      <button className="icon-button" aria-label="关闭目录" onClick={onClose}><X size={14}/></button>
    </header>
    <div ref={list}>
      {results.length>0&&<div className="turn-directory-rows" style={{height:directory.getTotalSize()}}>
      {directory.getVirtualItems().map(({index:i,start})=>{
        const {message,number}=results[i];
        return <button key={message.id} type="button" title={promptTitle(message)} style={{transform:`translateY(${start}px)`}}
        aria-current={message.id===current?'location':undefined} data-selected={i===index||undefined}
        onClick={()=>onJump(message.id)}>
        <small>{String(number).padStart(2,'0')}</small><span>{promptTitle(message)}</span>
        {Number.isFinite(new Date(message.at).getTime())&&<time>{messageClock.format(message.at)}</time>}
      </button>;})}
      </div>}
      {!results.length&&<p>未找到对应指令</p>}
    </div>
  </section>;
}

function loadFolded(id:string):Set<string>{
  try {
    const value:unknown=JSON.parse(localStorage.getItem(foldedKey(id))??'[]');
    return new Set(Array.isArray(value)?value.filter((item):item is string=>typeof item==='string'):[]);
  } catch {return new Set();}
}
const MessageRow=memo(function MessageRow({message,provider,demo,sending,searchCurrent,marked,expanded,toggleExpanded,turnFolded,toggleTurn,onOpenLink,onOpenLocalPath,onQuote,onReuse,onFork,onKeep,kept,streaming}:{
  message:Message;provider:string;demo:boolean;sending:boolean;searchCurrent:boolean;expanded:boolean;toggleExpanded:(id:string)=>void;
  turnFolded?:boolean;toggleTurn:(id:string)=>void;marked:boolean;
  onOpenLink?: (url:string)=>void;onOpenLocalPath?:(path:string)=>void;
  onQuote?:(text:string)=>void;onReuse?:(text:string)=>void;onFork?:(id:string)=>void;
  onKeep?:KeepMessage;kept:boolean;streaming:boolean;
}){
  const user = message.role === 'user';
  const keepLabel = kept ? '查看地图产物' : '保留到地图';
  const steered = user && message.id.startsWith('steer-');
  const body = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);
  useLayoutEffect(() => {
    const element = body.current;
    if (!element) return;
    const measure = () => {if (element.clientWidth) setOverflow(element.scrollHeight > 176);};
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [message.text, user]);
  const folded = user && overflow && !expanded && !searchCurrent;
  const date = new Date(message.at);
  const time = Number.isNaN(date.getTime()) ? undefined : messageClock.format(date);
  return <article className={`message message-${message.role}`} data-message-id={message.id} data-search-current={searchCurrent?true:undefined} data-jump={marked||undefined}
    aria-label={user ? '你的消息' : `${provider} 的回复`}>
    {!user?<MarkdownView value={message.text} onOpenLink={onOpenLink} onOpenLocalPath={onOpenLocalPath} allowRemoteImages={false} codeActions searchCurrent={searchCurrent}/>:
      !!message.text&&<div className="message-bubble">
        <div ref={body} className={`message-text${folded?' is-folded':''}`}>{message.text}</div>
        {overflow&&!searchCurrent&&<button type="button" className="message-fold" aria-expanded={!folded} onClick={()=>toggleExpanded(message.id)}>
          {folded?<ChevronDown size={14}/>:<ChevronUp size={14}/>} {folded?'展开消息':'收起消息'}
        </button>}
      </div>}
    {!!message.files?.length&&<ul className="message-files" aria-label="引用和附件">{message.files.map(file=>{
      const attachment=file.kind==='attachment';
      const label=`${attachment?'附件':'引用'}：${file.name}`;
      return <li key={`${file.kind}:${file.path}`} aria-label={label} title={label}>
        {attachment?<Paperclip size={13} aria-hidden="true"/>:<FileText size={13} aria-hidden="true"/>}
        <span className="message-file-name">{file.name}</span>
      </li>;
    })}</ul>}
    <div className={`message-meta${sending?' message-sending':steered?' message-steered':''}`}>
      {turnFolded!==undefined&&<button type="button" className="message-turn-toggle" aria-expanded={!turnFolded}
        title={turnFolded?'展开本轮回复':'折叠本轮回复'} aria-label={turnFolded?'展开本轮回复':'折叠本轮回复'}
        onClick={()=>toggleTurn(message.id)}>
        {turnFolded?<ChevronRight size={14}/>:<ChevronDown size={14}/>}
        {turnFolded&&'展开回复'}
      </button>}
      {!!message.text&&<CopyButton text={message.text} label={user?'复制消息':'复制回复'}/>}
      {!!message.text&&onQuote&&<button type="button" className="message-action" title="引用整条消息" aria-label="引用整条消息"
        onClick={()=>onQuote(message.text)}><Quote size={13}/></button>}
      {!user&&onKeep&&!!message.text.trim()&&<button type="button" className="message-action message-keep"
        aria-label={keepLabel} title={streaming?'回复完成后可保留':keepLabel} data-kept={kept||undefined}
        disabled={streaming} onClick={()=>onKeep(message)}>
        {kept?<BookmarkCheck size={14}/>:<Bookmark size={14}/>}<span>{keepLabel}</span>
      </button>}
      {user&&!!message.text&&onReuse&&<button type="button" className="message-action" title="追加到草稿（仅文本）" aria-label="复用指令"
        onClick={()=>onReuse(message.text)}><TextCursorInput size={14}/></button>}
      {onFork&&<button type="button" className="message-action" title="从这里新建分支" aria-label="从这里新建分支"
        onClick={()=>onFork(message.id)}><GitBranch size={13}/></button>}
      {steered&&<span>插话</span>}
      {demo&&!user&&<span>模拟回复</span>}
      {sending?<span role="status">正在发送…</span>:time&&<time dateTime={date.toISOString()} title={date.toLocaleString('zh-CN')}>{time}</time>}
    </div>
  </article>;
});
export const SessionTranscript=memo(function SessionTranscript({session,store,provider,demo,active=true,visible,onOpenLink,onOpenLocalPath,onQuote,onReuse,onFork,onKeep,keptIds,jump,activityRuns,sendingMessageId,children}:{
  session:AgentSession;store?:SessionTranscripts;provider:string;demo:boolean;active?:boolean;visible:boolean;onOpenLink?:(url:string)=>void;onOpenLocalPath?:(path:string)=>void;onQuote?:(text:string)=>void;activityRuns?:readonly Run[];sendingMessageId?:string;children:ReactNode;
  onReuse?:(text:string)=>void;onFork?:(id:string)=>void;jump?:{id:string;token:number};
  onKeep?:KeepMessage;keptIds?:ReadonlySet<string>;
}){
  const subscribe=useCallback((listener:()=>void)=>visible?store?.subscribe(session.id,listener)||(()=>{}):()=>{},[store,session.id,visible]);
  const snapshot=useCallback(()=>store?.get(session.id),[store,session.id]);
  const live=useSyncExternalStore(subscribe,snapshot,snapshot);
  const streamed=live&&live.revision>(session.nativeRevision||0)?live:undefined;
  const messages=streamed?.messages??session.messages;
  const progress=streamed?.activity;
  const activities=useMemo(()=>activityByMessage(activityRuns,progress),[activityRuns,progress]);
  const prompts=useMemo(()=>transcriptPrompts(messages),[messages]);
  // Live frames can arrive before the durable run update. Only guard that turn
  // and unpublished text; previous answers remain available during a new run.
  const durable=streamed?session.messages:undefined;
  const stableText=useMemo(()=>durable&&new Map(durable.map(message=>[message.id,message.text])),[durable]);
  const latestRun=activityRuns?.at(-1);
  const activeRun=latestRun?.state==='running'||latestRun?.state==='needs_input'?latestRun:undefined;
  function streaming(message:Message) {
    if(message.role!=='assistant')return false;
    if(stableText&&stableText.get(message.id)!==message.text)return true;
    return !!activeRun&&(message.id.startsWith(activeRun.id+'-')||prompts.byMessage.get(message.id)===activeRun.id+'-user');
  }
  const [saved]=useState(()=>positions.get(session.id));
  const [anchor]=useState(()=>saved?undefined:loadReading(session.id));
  const pending=useRef(anchor);
  const scroller=useRef<HTMLDivElement>(null),follow=useRef(!saved&&!anchor),offset=useRef(saved?.offset??0),wasVisible=useRef(false);
  const [detached,setDetached]=useState(!!saved);
  const [expanded,setExpanded]=useState<Set<string>>(()=>saved?.expanded??new Set(anchor?.expanded?[anchor.messageId]:[]));
  const expansion=useRef(expanded);
  expansion.current=expanded;
  const [folded,setFolded]=useState(()=>loadFolded(session.id));
  const toggleTurn=useCallback((id:string)=>{
    pending.current=undefined;
    follow.current=false;
    setFolded(current=>{
      const next=new Set(current);
      if(next.has(id))next.delete(id);else next.add(id);
      return next;
    });
  },[]);
  useEffect(()=>{
    try{
      if(folded.size)localStorage.setItem(foldedKey(session.id),JSON.stringify([...folded]));
      else localStorage.removeItem(foldedKey(session.id));
    }catch{/* The fold still applies in this pane. */}
  },[session.id,folded]);
  const toggleExpanded=useCallback((id:string)=>setExpanded(current=>{
    const next=new Set(current);
    if(next.has(id))next.delete(id);else next.add(id);
    return next;
  }),[]);
  const selectionHost=useRef<HTMLDivElement>(null);
  const [quote,setQuote]=useState<SelectionTools>();
  const [tools,setTools]=useState<Element|null>(null);
  const [directory,setDirectory]=useState<{current?:string}>();
  const directoryToggle=useRef<HTMLButtonElement>(null);
  const [target,setTarget]=useState<{id:string}>();
  const [marked,setMarked]=useState<string>();
  const lastJump=useRef<number|undefined>(undefined);
  const turns=useMemo(()=>messages.filter(message=>message.role==='user'),[messages]);
  const promptMarkers=useMemo(()=>{
    const step=Math.ceil(turns.length/32);
    return turns.length<5?[]:turns.filter((_,index)=>index%step===0||index===turns.length-1);
  },[turns]);
  const [searchOpen,setSearchOpen]=useState(false);
  const [query,setQuery]=useState('');
  const [selected,setSelected]=useState<TranscriptMatch>();
  const searchInput=useRef<HTMLInputElement>(null);
  const previousFocus=useRef<HTMLElement | null>(null);
  const focusSearch=useRef(false),scrollToMatch=useRef(false);
  const searchVisible=visible&&active&&searchOpen;
  const term=searchVisible?query.trim():'';
  const search=useMemo(()=>createTranscriptSearch(term),[term]);
  const matches=useMemo(()=>search(messages),[search,messages]);
  const matchIndex=Math.max(0,selected?matches.findIndex(match=>match.messageId===selected.messageId&&match.offset===selected.offset):0);
  const match=matches[matchIndex];
  const matchId=match?.messageId, matchOffset=match?.offset;
  const searchPrompt=matchId?prompts.byMessage.get(matchId):undefined;
  const visibleMessages=useMemo(()=>!folded.size?messages:messages.filter(message=>{
    const prompt=prompts.byMessage.get(message.id);
    return !prompt||message.id===prompt||!folded.has(prompt)||searchPrompt===prompt;
  }),[messages,folded,prompts,searchPrompt]);
  const rowById=useMemo(()=>new Map(visibleMessages.map((message,index)=>[message.id,index])),[visibleMessages]);
  const quoteRow=quote?rowById.get(quote.messageId):undefined;
  const quoteMessage=quoteRow===undefined?undefined:visibleMessages[quoteRow];
  const matchRow=matchId?rowById.get(matchId):undefined;
  const matchMessage=matchRow===undefined?undefined:visibleMessages[matchRow];
  const matchOccurrence=match?.occurrence;
  const windowed=messages.length>40;
  const latest=useRef(visibleMessages);latest.current=visibleMessages;
  const sizes=useRef(new Map<string,number>());
  const key=useCallback((index:number)=>visibleMessages[index]?.id||'transcript-footer',[visibleMessages]);
  const estimate=useCallback((index:number)=>Math.min(1200,Math.max(100,Math.ceil((latest.current[index]?.text.length||100)/75)*24+75)),[]);
  // display:none must not replace retained row measurements with zero-sized estimates.
  const observe=useCallback((instance:Virtualizer<HTMLDivElement,HTMLDivElement>,callback:(rect:Rect)=>void)=>observeElementRect(instance,rect=>{if(rect.width&&rect.height)callback(rect);}),[]);
  const measure=useCallback((element:HTMLDivElement)=>{const index=Number(element.dataset.index),id=key(index),height=element.getBoundingClientRect().height;if(height)sizes.current.set(id,height);return height||sizes.current.get(id)||estimate(index);},[key,estimate]);
  const virtualizer=useVirtualizer<HTMLDivElement,HTMLDivElement>({count:windowed?visibleMessages.length+1:0,getScrollElement:()=>scroller.current,getItemKey:key,estimateSize:estimate,overscan:5,enabled:windowed,initialOffset:()=>offset.current,initialMeasurementsCache:saved?.sizes,anchorTo:'end',followOnAppend:false,scrollEndThreshold:-1,observeElementRect:observe,measureElement:measure});
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange=(item,_delta,instance)=>follow.current||item.end<=(instance.scrollOffset||0);
  const total=virtualizer.getTotalSize();
  const virtualItems=virtualizer.getVirtualItems();
  const quoteMounted=!windowed||virtualItems.some(item=>item.index===quoteRow);
  const matchMounted=!windowed||virtualItems.some(item=>item.index===matchRow);
  const toEnd=useCallback(()=>{
    if(windowed)virtualizer.scrollToEnd({behavior:'auto'});else if(scroller.current)scroller.current.scrollTop=scroller.current.scrollHeight;
  },[virtualizer,windowed]);
  useLayoutEffect(()=>{
    setTools(selectionHost.current?.closest('.session-view')?.querySelector('.session-context-tools')??null);
    const element=scroller.current!;
    let timer:number|undefined;
    let removed=false;
    const unsubscribe=watchReading(session.id,()=>{removed=true;window.clearTimeout(timer);});
    const flush=()=>{
      window.clearTimeout(timer);
      if(removed||pending.current||!element.clientHeight)return;
      if(follow.current||element.scrollHeight-element.scrollTop-element.clientHeight<=16) {
        saveReading(session.id);
        return;
      }
      const anchor=captureReading(element,expansion.current);
      if(anchor)saveReading(session.id,anchor);
    };
    const schedule=()=>{
      window.clearTimeout(timer);
      timer=window.setTimeout(flush,150);
    };
    const hidden=()=>{if(document.visibilityState==='hidden')flush();};
    element.addEventListener('scroll',schedule);
    window.addEventListener('pagehide',flush);
    document.addEventListener('visibilitychange',hidden);
    return ()=>{
      element.removeEventListener('scroll',schedule);
      window.removeEventListener('pagehide',flush);
      document.removeEventListener('visibilitychange',hidden);
      unsubscribe();
      flush();
      positions.delete(session.id);
      if(removed||pending.current||follow.current)return;
      positions.set(session.id,{offset:offset.current,sizes:virtualizer.takeSnapshot(),expanded:expansion.current});
      if(positions.size>24)positions.delete(positions.keys().next().value!);
    };
  },[session.id,virtualizer]);
  useLayoutEffect(()=>{
    const element=scroller.current;if(!element||!visible)return;
    const observer=new ResizeObserver(()=>{
      if(!element.clientHeight||pending.current)return;
      if(follow.current)toEnd();
      else if(!wasVisible.current) {
        if(windowed)virtualizer.scrollToOffset(offset.current);
        else element.scrollTop=offset.current;
      }
      wasVisible.current=true;
    });
    observer.observe(element);
    return()=>{observer.disconnect();wasVisible.current=false;};
  },[visible,toEnd,virtualizer,windowed]);
  useLayoutEffect(()=>{
    const element=scroller.current;
    if(!visible||!element||!element.clientHeight||pending.current)return;
    if(follow.current)toEnd();
    else if(!wasVisible.current){
      if(windowed)virtualizer.scrollToOffset(offset.current);
      else element.scrollTop=offset.current;
    }
    wasVisible.current=true;
    if(!follow.current)setDetached(element.scrollHeight-element.scrollTop-element.clientHeight>24);
  },[visible,visibleMessages,activities,total,children,toEnd,virtualizer,windowed]);

  // Native sessions initially have no messages. Wait for the actual transcript,
  // then seek by message ID and adjust the inset once the row is measured.
  const restoreId=anchor&&(rowById.has(anchor.messageId)?anchor.messageId:prompts.byMessage.get(anchor.messageId));
  const restoreRow=restoreId?rowById.get(restoreId):undefined;
  const loaded=messages.length>0||session.nativeRevision!==undefined;
  const jumping=jump&&lastJump.current!==jump.token&&messages.some(message=>message.id===jump.id)?jump:undefined;
  useLayoutEffect(()=>{
    const element=scroller.current;
    const saved=pending.current;
    if(!visible||!saved||!element||!loaded||jumping)return;
    if(restoreRow===undefined||!restoreId){
      pending.current=undefined;
      follow.current=true;
      saveReading(session.id);
      toEnd();
      return;
    }
    const selector='[data-message-id="'+CSS.escape(restoreId)+'"]';
    const inset=restoreId===saved.messageId?saved.inset:0;
    let frame=0,passes=0,stable=0;
    const restore=()=>{
      if(!pending.current||!element.clientHeight)return;
      const row=element.querySelector<HTMLElement>(selector)?.parentElement;
      if(!row){
        if(windowed)virtualizer.scrollToIndex(restoreRow,{align:'start'});
      }else{
        const box=row.getBoundingClientRect();
        const delta=box.top-element.getBoundingClientRect().top+Math.min(box.height-1,Math.max(-32,inset));
        if(Math.abs(delta)>.75){
          stable=0;
          if(windowed)virtualizer.scrollToOffset(element.scrollTop+delta);
          else element.scrollTop+=delta;
        }else stable++;
      }
      if(stable<2&&++passes<10){frame=requestAnimationFrame(restore);return;}
      pending.current=undefined;
      wasVisible.current=true;
      offset.current=element.scrollTop;
      const distance=element.scrollHeight-offset.current-element.clientHeight;
      follow.current=distance<16;
      setDetached(distance>24);
    };
    const observer=new ResizeObserver(()=>{if(element.clientHeight){observer.disconnect();restore();}});
    if(element.clientHeight)restore();else observer.observe(element);
    return ()=>{observer.disconnect();cancelAnimationFrame(frame);};
  },[visible,loaded,jumping,session.id,restoreRow,restoreId,toEnd,windowed,virtualizer]);

  const closeSearch=useCallback(()=>{
    setSearchOpen(false);
    setQuery('');
    setSelected(undefined);
    const element=scroller.current;
    if(element&&element.scrollHeight-element.scrollTop-element.clientHeight<16){
      follow.current=true;
      setDetached(false);
    }
    const previous=previousFocus.current;
    (previous?.isConnected?previous:element)?.focus({preventScroll:true});
    previousFocus.current=null;
  },[]);
  const openSearch=useCallback(()=>{
    pending.current=undefined;
    setDirectory(undefined);
    if(searchVisible){searchInput.current?.focus({preventScroll:true});searchInput.current?.select();return;}
    previousFocus.current=document.activeElement instanceof HTMLElement?document.activeElement:null;
    focusSearch.current=true;
    setSearchOpen(true);
  },[searchVisible]);
  function openDirectory(){
    if(searchVisible)closeSearch();
    const element=scroller.current;
    const top=element?.getBoundingClientRect().top??0;
    const message=Array.from(element?.querySelectorAll<HTMLElement>('[data-message-id]')??[])
      .find(article=>article.getBoundingClientRect().bottom>top)?.dataset.messageId;
    setDirectory({current:message?prompts.byMessage.get(message):undefined});
  }
  const closeDirectory=useCallback(()=>{
    setDirectory(undefined);
    directoryToggle.current?.focus({preventScroll:true});
  },[]);
  useEffect(()=>{
    if(!directory)return;
    if(!visible||!active){setDirectory(undefined);return;}
    const outside=(event:Event)=>{
      if(!(event.target instanceof Element)||directoryToggle.current?.contains(event.target)
        ||selectionHost.current?.querySelector('.turn-directory')?.contains(event.target))return;
      setDirectory(undefined);
    };
    document.addEventListener('pointerdown',outside,true);
    document.addEventListener('focusin',outside,true);
    return()=>{document.removeEventListener('pointerdown',outside,true);document.removeEventListener('focusin',outside,true);};
  },[directory,visible,active]);
  useLayoutEffect(()=>{
    if(!visible||!active||!scroller.current)return;
    const view=scroller.current.closest('.session-view')||scroller.current.parentElement;
    const tabPanel=view?.closest('[role="tabpanel"]');
    function find(event:KeyboardEvent){
      if(event.defaultPrevented||event.isComposing||event.keyCode===229||!(event.target instanceof Element))return;
      const target=event.target;
      const fromView=view?.contains(target);
      const fromTab=tabPanel?.id&&target.closest('[role="tab"][aria-selected="true"]')?.getAttribute('aria-controls')===tabPanel.id;
      if(!fromView&&!fromTab)return;
      if((directory||searchVisible)&&event.key==='Escape'){
        if(target.closest('textarea[aria-controls], [role="listbox"], [role="menu"]'))return;
        event.preventDefault();
        event.stopPropagation();
        if(directory)closeDirectory();else closeSearch();
        return;
      }
      if(!(event.ctrlKey||event.metaKey)||event.altKey||event.shiftKey||event.key.toLowerCase()!=='f')return;
      event.preventDefault();
      event.stopPropagation();
      openSearch();
    }
    window.addEventListener('keydown',find,true);
    return()=>window.removeEventListener('keydown',find,true);
  },[visible,active,searchVisible,closeSearch,openSearch,directory,closeDirectory]);

  useLayoutEffect(()=>{
    if(searchVisible&&focusSearch.current){searchInput.current?.focus({preventScroll:true});focusSearch.current=false;}
  },[searchVisible]);

  useEffect(()=>{
    if(!active||!visible){setQuote(undefined);return;}
    function readSelection(){
      const selected=window.getSelection(),host=selectionHost.current,log=scroller.current;
      if(!selected||selected.isCollapsed||selected.rangeCount!==1||!host||!log){setQuote(undefined);return;}
      const start=selectedReply(selected.anchorNode);
      const messageId=start?.dataset.messageId;
      if(!start||!messageId||!log.contains(start)||selectedReply(selected.focusNode)!==start){setQuote(undefined);return;}
      const text=selected.toString().trim();
      if(!text){setQuote(undefined);return;}
      const area=host.getBoundingClientRect(),rect=selected.getRangeAt(0).getBoundingClientRect();
      if(rect.bottom<=area.top||rect.top>=area.bottom){setQuote(undefined);return;}
      const top=rect.top-area.top;
      const y=top<40&&rect.bottom+40<area.bottom?rect.bottom-area.top+5:Math.max(5,top-40);
      setQuote({messageId,text,x:rect.left+rect.width/2-area.left,y,width:area.width});
    }
    document.addEventListener('selectionchange',readSelection);
    return()=>document.removeEventListener('selectionchange',readSelection);
  },[active,visible,session.id]);
  function finishSelection(){
    window.getSelection()?.removeAllRanges();
    setQuote(undefined);
  }

  useLayoutEffect(()=>{
    if(matchRow===undefined){scrollToMatch.current=false;return;}
    follow.current=false;
    scrollToMatch.current=true;
    if(windowed&&!scroller.current?.querySelector('[data-search-current]'))virtualizer.scrollToIndex(matchRow,{align:'start',behavior:'auto'});
  },[term,matchId,matchRow,matchOffset,virtualizer,windowed]);

  useLayoutEffect(()=>{
    const element=scroller.current;
    if(!element||!matchMounted||matchOccurrence===undefined)return;
    const message=element.querySelector<HTMLElement>('[data-search-current]');
    if(!message)return;
    const contents=message.querySelectorAll<HTMLElement>('.message-text,:scope>.markdown-content,.message-file-name');
    const range=matchingTextRange(contents,transcriptSearchPattern(term),matchOccurrence);
    if(range)CSS.highlights?.set('draftway-search-current',new Highlight(range));
    const frame=scrollToMatch.current?requestAnimationFrame(()=>{
      scrollToMatch.current=false;
      const target=(range||message).getBoundingClientRect();
      const top=element.getBoundingClientRect().top;
      const position=Math.max(0,element.scrollTop+target.top-top-Math.max(14,(element.clientHeight-target.height)/2));
      if(windowed)virtualizer.scrollToOffset(position,{behavior:'auto'});else element.scrollTop=position;
    }):0;
    return()=>{
      if(frame)cancelAnimationFrame(frame);
      CSS.highlights?.delete('draftway-search-current');
    };
  },[term,matchMessage,matchMounted,matchOccurrence,matchRow,virtualizer,windowed]);

  function seek(direction:number){
    if(matches.length)setSelected(matches[(matchIndex+direction+matches.length)%matches.length]);
  }
  function readScroll(){const element=scroller.current;if(!element||!visible||!element.clientHeight||pending.current)return;const top=element.scrollTop,distance=element.scrollHeight-top-element.clientHeight;
    if(quote)setQuote(undefined);
    if(top<offset.current-2&&distance>60)follow.current=false;
    if(top>offset.current&&distance<16&&!matchId)follow.current=true;
    offset.current=top;setDetached(!follow.current&&distance>24);
  }
  // Resolve folding before asking the virtualizer for a row. A jump is a command,
  // not a permanent scroll anchor: subsequent output must never repeat it.
  const navigate=useCallback((id:string)=>{
    pending.current=undefined;
    follow.current=false;
    setDirectory(undefined);
    setSearchOpen(false);
    setSelected(undefined);
    setQuery('');
    const prompt=prompts.byMessage.get(id);
    if(prompt&&prompt!==id)setFolded(current=>{
      if(!current.has(prompt))return current;
      const next=new Set(current);
      next.delete(prompt);
      return next;
    });
    setTarget({id});
  },[prompts]);
  useLayoutEffect(()=>{
    if(!visible||!jumping)return;
    lastJump.current=jumping.token;
    navigate(jumping.id);
  },[visible,jumping,navigate]);
  const targetRow=target?rowById.get(target.id):undefined;
  useLayoutEffect(()=>{
    const element=scroller.current;
    if(!visible||!element||!target||targetRow===undefined)return;
    const go=()=>{
      follow.current=false;
      element.focus({preventScroll:true});
      if(windowed)virtualizer.scrollToIndex(targetRow,{align:'start',behavior:'auto'});
      else{
        const message=element.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(target.id)}"]`);
        if(message)element.scrollTop+=message.getBoundingClientRect().top-element.getBoundingClientRect().top-16;
      }
      setMarked(target.id);
      setTarget(undefined);
    };
    // A newly created dock scene may be selected before it has a measured slot.
    if(!element.clientHeight){
      const observer=new ResizeObserver(()=>{if(element.clientHeight){observer.disconnect();go();}});
      observer.observe(element);
      return()=>observer.disconnect();
    }
    // The first native frame can also enable windowing. Let the virtualizer
    // attach and finish measuring before consuming the one-shot jump.
    if(windowed){
      const frame=requestAnimationFrame(go);
      return()=>cancelAnimationFrame(frame);
    }
    go();
  },[visible,target,targetRow,virtualizer,windowed]);
  useEffect(()=>{
    if(!marked)return;
    const timer=setTimeout(()=>setMarked(undefined),1800);
    return()=>clearTimeout(timer);
  },[marked]);
  const row=(message:Message)=>{
    const entries=activities.get(message.id);
    const inProgress=streaming(message);
    const isPrompt=message.role==='user';
    const collapsed=isPrompt&&folded.has(message.id)&&searchPrompt!==message.id;
    return <>
      <MessageRow message={message} provider={provider} demo={demo} sending={message.id===sendingMessageId} searchCurrent={message.id===matchId}
        expanded={expanded.has(message.id)} toggleExpanded={toggleExpanded} marked={message.id===marked}
        turnFolded={isPrompt&&searchPrompt!==message.id&&(prompts.withReplies.has(message.id)||entries)?collapsed:undefined}
        toggleTurn={toggleTurn} onOpenLink={onOpenLink} onOpenLocalPath={onOpenLocalPath}
        onQuote={onQuote} onReuse={onReuse} onFork={onFork} onKeep={onKeep}
        kept={!!keptIds?.has(message.id)} streaming={inProgress}/>
      {!collapsed && entries && <TranscriptActivities entries={entries}/>}
    </>;
  };
  return <div className="transcript-host" ref={selectionHost}>
    {tools&&messages.length>0&&createPortal(<>
      {turns.length>0&&<button ref={directoryToggle} type="button" className="icon-button"
        aria-label="轮次目录" title={`轮次目录 · ${turns.length} 轮`} aria-expanded={!!directory}
        onClick={directory?closeDirectory:openDirectory}><List size={15}/></button>}
      <button type="button" className="icon-button" aria-label="查找会话内容" title="查找会话内容（Ctrl + F）"
        aria-expanded={searchVisible} onClick={searchVisible?closeSearch:openSearch}><Search size={14}/></button>
    </>,tools)}
    {directory&&active&&visible&&<TurnDirectory turns={turns} current={directory.current} onJump={navigate} onClose={closeDirectory}/>}
    {searchVisible&&<div role="search" aria-label="查找会话内容" className="transcript-search">
    <Search size={15} aria-hidden="true"/>
    <input ref={searchInput} aria-label="查找会话内容" placeholder="查找会话内容" value={query} onChange={event=>{setQuery(event.target.value);setSelected(undefined);}}
      onKeyDown={event=>{if(event.key==='Enter'&&!event.nativeEvent.isComposing&&event.keyCode!==229){event.preventDefault();seek(event.shiftKey?-1:1);}}}/>
    <span role="status">{term?(matches.length?`${matchIndex+1} / ${matches.length}`:'无匹配'):' '}</span>
    <button type="button" disabled={!matches.length} aria-label="上一个匹配" title="上一个匹配（Shift + Enter）" onClick={()=>seek(-1)}><ChevronUp size={16}/></button>
    <button type="button" disabled={!matches.length} aria-label="下一个匹配" title="下一个匹配（Enter）" onClick={()=>seek(1)}><ChevronDown size={16}/></button>
    <button type="button" aria-label="关闭查找" title="关闭查找（Esc）" onClick={closeSearch}><X size={16}/></button>
  </div>}<div className={`transcript ${windowed?'windowed-transcript':''}`} ref={scroller} role="log" aria-label="会话记录" aria-live="off" aria-keyshortcuts="Control+F Meta+F" tabIndex={0} onScroll={readScroll}
    onWheel={event=>{pending.current=undefined;if(event.deltaY<0)follow.current=false;}} onTouchStart={()=>{pending.current=undefined;follow.current=false;}}
    onPointerDown={()=>{pending.current=undefined;}}
    onKeyDown={event=>{pending.current=undefined;if(['PageUp','Home','ArrowUp'].includes(event.key))follow.current=false;}}>
    {windowed?<div className="transcript-sizer" style={{height:total}}>{virtualItems.map(item=><div key={item.key} ref={virtualizer.measureElement} data-index={item.index} className="transcript-row" style={{transform:`translateY(${item.start}px)`}}>{item.index<visibleMessages.length?row(visibleMessages[item.index]):children}</div>)}</div>:
      <>{visibleMessages.map(message=><div className="transcript-flow-row" key={message.id}>{row(message)}</div>)}{children}</>}
  </div>
  {!!promptMarkers.length&&<nav className="transcript-prompt-rail" aria-label="跳转到历史消息">{promptMarkers.map(message=>{
    const preview=promptTitle(message);
    return <button type="button" key={message.id} title={preview} aria-label={`跳到：${preview}`} onClick={()=>navigate(message.id)}><i/></button>;
  })}</nav>}
  {active&&visible&&quote&&quoteMounted&&quoteMessage?.role==='assistant'&&<div role="group" aria-label="选段操作" className="transcript-quote"
    style={{left:6,top:quote.y,transform:`translateX(clamp(0px, calc(${quote.x-6}px - 50%), calc(${quote.width-12}px - 100%)))`}}
    onPointerDown={event=>event.preventDefault()} onKeyDown={event=>{if(event.key==='Escape'){event.stopPropagation();finishSelection();}}}>
    <CopyButton key={quote.text} text={quote.text} label="复制选段"/>
    {onQuote&&<button type="button" title="添加到对话" aria-label="添加到对话"
      onClick={()=>{finishSelection();onQuote(quote.text);}}><Quote size={13}/><span>添加到对话</span></button>}
    {onKeep&&<button type="button" aria-label="保留选段" title={streaming(quoteMessage)?'回复完成后可保留':'保留选段'}
      disabled={streaming(quoteMessage)} onClick={()=>{finishSelection();onKeep(quoteMessage,quote.text);}}>
      <Bookmark size={13}/><span>保留选段</span></button>}
  </div>}
  {detached&&<button type="button" className="jump-to-latest" aria-label="回到最新消息" title="回到最新消息" onClick={()=>{pending.current=undefined;follow.current=true;setDetached(false);toEnd();}}><ArrowDown size={16}/></button>}</div>;
});
