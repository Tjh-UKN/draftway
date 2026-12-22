import {useCallback,useEffect,useId,useMemo,useRef,useState} from 'react';
import {Layers, GitBranch, ChevronRight, CircleAlert, Files, FolderOpen,  LoaderCircle, MessageSquare, PanelsLeftRight, Terminal, Trash2} from 'lucide-react';
import {latestRun, sessionNodeIds, statusNames, type AgentSession, type ClaudePermissionMode, type Message, type WorkbenchState} from './core';
import {sessionAdapter} from './adapters';
import {agentNames} from './integrations';
import {modelCatalogDirectory, useAgentRuntime, type AgentModelOptions} from './NativeAgents';
import {invoke} from '@tauri-apps/api/core';
import {listen} from '@tauri-apps/api/event';
import {SessionComposer,type SessionComposerHandle} from './SessionComposer';
import {enqueueChatMessage} from './chat-queue';
import type {ChatFile} from './session-files';
import {SessionTranscript} from './SessionTranscript';
import {LiveRunBar} from './RunActivity';
import {BranchDialog,SessionReview,type Branch,type ReviewActions} from './SessionReview';
import {Star} from './ui';
import {AgentComposerOptions, ClaudePermissionPicker} from './AgentComposerOptions';
import {isHtmlReport,openLocalReport} from './local-report';
import CopyButton from '../CopyButton';
import {SessionRequest} from './SessionRequest';
import {ManagementMenu} from './ManagementMenu';

const chatWidths = {standard:'标准宽度', wide:'加宽', full:'占满分栏'} as const;
type ChatWidth = keyof typeof chatWidths;
function savedChatWidth(): ChatWidth {
  try {
    const width=localStorage.getItem('draftway-chat-width');
    return width==='wide'||width==='full'?width:'standard';
  } catch {return 'standard';}
}

export type ChangeState = (update: (state: WorkbenchState) => WorkbenchState) => void;
export function SessionStatus({state, session}: {state: WorkbenchState; session: AgentSession}) {
  const status = latestRun(state, session.id)?.state || 'idle';
  return <span className={`session-status status-${status}`}>{status === 'running' ? <LoaderCircle size={12} className="spinning"/> : <i/>}{session.unread && status === 'succeeded' ? '待查看' : statusNames[status]}</span>;
}
export function SessionRow({state, session, onOpen, history}: {state: WorkbenchState; session: AgentSession; onOpen: () => void; history?:boolean}) {
  const provider=agentNames[session.agentId||'codex'];
  const preview=history&&session.messages.at(-1)?.text.trim().replace(/\s+/g,' ').slice(0,110);
  return <button className="session-row" type="button" onClick={onOpen}><MessageSquare size={17}/><span><strong>{session.title}</strong>
    <small>{provider}{session.worktree?(session.worktree.removed?' · 已归档':' · 独立工作树'):null}{preview?` · ${preview}`:session.integrationId==='demo-agent'?' · 模拟':null}</small></span>
    <SessionStatus state={state} session={session}/>{!history&&<ChevronRight size={14}/>}</button>;
}
export function SessionView({state, session, change, onNode, onDelete, active = true, visible = true, jump, review, onBranch, onBatch, onTreeReview, onKeep, keepNotice}: {keepNotice?:React.ReactNode;onKeep?:(sessionId:string,message:Message,excerpt?:string)=>void;onBatch?:(batch:string)=>void;onTreeReview?:(id:string)=>void;jump?:{id:string;token:number};review?:ReviewActions;onBranch?:(branch:Branch)=>void;state: WorkbenchState; session: AgentSession; change: ChangeState; onNode: (id?: string) => void; onDelete?: () => void; active?: boolean; visible?: boolean}) {
  const adapter = sessionAdapter(session.integrationId);
  const runtime = useAgentRuntime();
  const demo = session.integrationId === 'demo-agent';
  const hasModelOptions = Object.hasOwn(agentNames, session.integrationId);
  const batch=session.worktree?.batch??session.parallelBatch??session.sourceBatch;
  const batchSize=batch?state.sessions.filter(item=>(item.worktree?.batch??item.parallelBatch)===batch).length:0;
  const removed=!!session.worktree?.removed;
  const [reviewOpen,setReviewOpen]=useState(false);
  const [fork,setFork]=useState<{id:string;messages:AgentSession['messages']}>();
  const [origin,setOrigin]=useState<typeof jump>();
  const openFork=useCallback((id:string)=>{
    const live=runtime?.transcripts?.get(session.id);
    setFork({id,messages:live&&live.revision>(session.nativeRevision??0)?live.messages:session.messages});
  },[runtime?.transcripts,session.id,session.nativeRevision,session.messages]);
  const [modelOptions, setModelOptions] = useState<{scope: string; options?: AgentModelOptions; error?: string} | null>(null);
  const [optionsRetry, setOptionsRetry] = useState(0);
  const readModelOptions = runtime?.modelOptions;
  const {id, integrationId: backend, cwd} = session;
  const [permissionPending, setPermissionPending] = useState(false);
  const [permissionError, setPermissionError] = useState('');
  const sessionRuns = useMemo(() => state.runs.filter(run => run.sessionId === id), [state.runs, id]);
  const activityRuns = demo ? undefined : sessionRuns;
  const unsentRuns = sessionRuns.filter(run => run.state === 'failed' && run.pendingText !== undefined);
  const directory = cwd && modelCatalogDirectory(cwd);
  const modelOptionsScope = JSON.stringify([id, backend, directory]);
  const fetchOptions = !removed && hasModelOptions && !!session.nativeRevision && visible && !runtime?.readOnly;
  useEffect(() => {
    if (!readModelOptions || !fetchOptions) return;
    let active = true;
    let request = 0;
    const refresh = () => {
      if (!active) return;
      const revision = ++request;
      void readModelOptions(id).then(
        options => {if (active && revision === request) setModelOptions({scope: modelOptionsScope, options});},
        error => {if (active && revision === request) setModelOptions(current => current?.scope === modelOptionsScope && current.options
          ? current : {scope: modelOptionsScope, error: String(error)});},
      );
    };
    setModelOptions(current => current?.scope === modelOptionsScope && current.options ? current : {scope: modelOptionsScope});
    const subscription = listen<{backend: string; cwd: string}>('agent-model-catalog', ({payload}) => {
      if (payload.backend === backend && directory && modelCatalogDirectory(payload.cwd) === directory) refresh();
    });
    void subscription.then(refresh, refresh);
    return () => {active = false; void subscription.then(unlisten => unlisten()).catch(() => {});};
  }, [readModelOptions, fetchOptions, id, backend, directory, modelOptionsScope, optionsRetry]);
  const currentOptions = modelOptions?.scope === modelOptionsScope ? modelOptions : undefined;
  const canSend = !removed && (demo ? !!adapter : !!runtime && !runtime.readOnly && !!session.nativeRevision && !permissionPending);
  const composer=useRef<SessionComposerHandle>(null);
  const surface=useRef<HTMLDivElement>(null);
  const addQuote=useCallback((text:string)=>composer.current?.quote(text),[]);
  const insert=useCallback((text:string)=>composer.current?.insert(text),[]);
  const [width,setWidth]=useState(savedChatWidth);
  const widthControl=useId();
  const [widthMenu,setWidthMenu]=useState<{x:number;y:number;trigger:HTMLButtonElement}>();
  useEffect(()=>{if(!active)setWidthMenu(undefined);},[active]);
  const [linkError,setLinkError]=useState('');
  const openLink=useCallback((url:string)=>{setLinkError('');void invoke('open_external_url',{url}).catch(error=>setLinkError(String(error)));},[]);
  const openLocalPath=useCallback((path:string)=>{setLinkError('');if(isHtmlReport(path)){change(state=>openLocalReport(state,session.workspaceId,path));return;}void invoke('open_session_path',{id:session.id,path}).catch(error=>setLinkError(String(error)));},[session.id,session.workspaceId,change]);
  const run = latestRun(state, session.id);
  const sendingMessageId=run?.state==='running'&&run.pendingText!==undefined?`${run.id}-user`:undefined;
  const busy = run?.state === 'running' || run?.state === 'needs_input';
  const canSteer=canSend&&hasModelOptions&&!!session.sourceId&&run?.state==='running'&&!run.stopping&&
    !session.requests?.length&&(run.phase==='executing'||run.phase==='responding');
  const space = state.spaces.find(s => s.id === session.workspaceId)!;
  const keep = useCallback((message:Message,excerpt?:string)=>onKeep?.(session.id,message,excerpt),[onKeep,session.id]);
  const keptIds = useMemo(()=>new Set(space.nodes.flatMap(({sourceMessage:source})=>
    source?.sessionId===session.id && source.excerpt===undefined ? [source.messageId] : []
  )),[space.nodes,session.id]);
  const nodeId = sessionNodeIds(session).find(id => space.nodes.some(node => node.id === id));
  const node = space.nodes.find(item => item.id === nodeId);
  const provider = agentNames[session.agentId || 'codex'];
  const send=useCallback((text:string,files:ChatFile[]) => {
    if (!canSend) return false;
    if (!demo) {
      if (busy || session.queuedMessages?.length) {
        const message = {id:crypto.randomUUID(), text, files, model:session.selectedModel, effort:session.selectedEffort};
        change(current => enqueueChatMessage(current, session.id, message));
        return;
      }
      return runtime?.send({...session,draft:text,draftFiles:files});
    }
    if (busy) return false;
    const id = crypto.randomUUID(); const at = Date.now();
    if (adapter) change(current => adapter.start(current, session.id, text, 'succeeded', id, at));
  },[busy,canSend,demo,runtime,session,adapter,change]);
  const stop=useCallback(()=>{if(demo&&run&&adapter)change(current=>adapter.cancel(current,run.id));else runtime?.stop(session.id);},[demo,run,adapter,change,runtime,session.id]);
  async function selectPermissionMode(mode: ClaudePermissionMode) {
    if (!runtime || permissionPending || mode === (session.claudePermissionMode ?? 'default')) return;
    setPermissionPending(true);
    setPermissionError('');
    try {
      await runtime.setClaudePermissionMode(id, mode);
    } catch (error) {
      setPermissionError(`授权模式切换失败。 ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setPermissionPending(false);
    }
  }
  const firstMessage=!session.messages.length&&!unsentRuns.length&&!run;
  return <div className="session-view" ref={surface} data-chat-width={width} aria-label={`会话：${session.title}`}>
    <div className="session-context">
      <span><Terminal size={14}/>{provider}{demo && <small className="simulation-badge">模拟</small>}</span>
      {!demo && session.cwd && <span className="session-directory" title={session.cwd}>{session.cwd}</span>}
      {node && <button className="text-button session-node-context" title={`查看节点素材 · ${node.title}`} onClick={() => onNode(node.id)}>
        <Files size={13}/><span>{node.title}</span><ChevronRight size={12}/>
      </button>}
      <div className="session-context-actions">
        <span className="session-context-tools"/>
        {batch&&batchSize>0&&onBatch&&<button type="button" className="icon-button session-open-review" title={'查看同批 '+batchSize+' 个会话'}
          aria-label="查看并行批次" onClick={()=>onBatch(batch)}><Layers size={15}/><span>{session.sourceBatch?'来源':'同批'} {batchSize}</span></button>}
        {session.worktree&&onTreeReview&&(removed?<small title={session.worktree.branch}>已归档 · 只读</small>:<button type="button" className="icon-button session-open-review" title={'工作树审查 · '+session.worktree.branch} aria-label="工作树审查" onClick={()=>onTreeReview(session.id)}><GitBranch size={15}/><span>工作树</span></button>)}
        {review&&<button type="button" className="icon-button session-open-review" title="会话审查 · 文件、上下文与对比" aria-label="会话审查" onClick={()=>setReviewOpen(true)}><FolderOpen size={15}/><span>审查</span></button>}
        {run&&!busy&&run.state!=='succeeded'&&<SessionStatus state={state} session={session}/>}
        <button type="button" id={widthControl} className="icon-button" aria-label="会话宽度" title={chatWidths[width]} aria-haspopup="menu"
          aria-expanded={active&&!!widthMenu} onClick={event=>{
            const box=event.currentTarget.getBoundingClientRect();
            setWidthMenu(widthMenu?undefined:{x:box.right-168,y:box.bottom+4,trigger:event.currentTarget});
          }}><PanelsLeftRight size={14}/></button>
        {onDelete && <button type="button" className="icon-button" aria-label="删除当前会话"
          title={busy?'请先停止当前执行，再删除会话':'删除当前会话'} disabled={busy} onClick={onDelete}><Trash2 size={14}/></button>}
      </div>
    </div>
    {active&&widthMenu&&<ManagementMenu x={widthMenu.x} y={widthMenu.y} keyboard trigger={widthMenu.trigger}
      actions={(Object.keys(chatWidths) as ChatWidth[]).map(value=>({label:chatWidths[value],checked:value===width,run:()=>{
        setWidth(value);
        try{localStorage.setItem('draftway-chat-width',value);}catch{/* The current pane still applies the preference. */}
      }}))} onClose={()=>setWidthMenu(undefined)}/>}
    {reviewOpen&&review&&<SessionReview session={session} state={state} {...review} readOnly={!!runtime?.readOnly}
      onJump={id=>{setReviewOpen(false);setOrigin({id,token:performance.now()});}} onInsert={canSend?insert:undefined} onClose={()=>setReviewOpen(false)}/>}
    {fork&&onBranch&&<BranchDialog session={session} {...fork} onClose={()=>setFork(undefined)} onCreate={branch=>{setFork(undefined);onBranch(branch);}}/>}
    {linkError&&<p className="agent-error session-file-error" role="alert">{linkError}</p>}
    <SessionTranscript session={session} store={runtime?.transcripts} provider={provider} demo={demo} active={active} visible={visible} onOpenLink={runtime?openLink:undefined} onOpenLocalPath={!demo&&runtime?openLocalPath:undefined} onQuote={canSend?addQuote:undefined}
      onKeep={onKeep?keep:undefined} keptIds={keptIds}
      onReuse={canSend?insert:undefined} onFork={onBranch&&!session.worktree?openFork:undefined} jump={origin&&origin.token>(jump?.token??-1)?origin:jump}
      activityRuns={activityRuns} sendingMessageId={sendingMessageId}>
      {firstMessage&&<div className="chat-empty"><Star size={35}/><h2>{node?.title||'与 '+provider+' 开始对话'}</h2>
        {canSend&&<div className="session-starters">{[
          ['制定计划','请先梳理目标、约束和待确认事项，给出分步计划与验收标准。暂不修改文件。\n\n'],
          ['分析问题','请分析以下问题，区分已知事实和假设，给出最小验证步骤。\n\n'],
          ['审查改动','请检查当前工作目录的改动，按影响排序列出问题、证据和建议补充的测试。只读审查。\n\n'],
        ].map(([label,prompt])=><button key={label} title={prompt} onClick={()=>insert(prompt)}>{label}</button>)}</div>}
      </div>}
      {run?.state === 'needs_input' && demo && <div className="run-attention"><CircleAlert size={16}/><span>需要你的输入</span><button className="primary-button" disabled={!adapter} onClick={() => {const at = Date.now(); change(current => adapter!.resume(current, run.id, at));}}>继续模拟</button></div>}
      {(session.connectionError || (run?.pendingText === undefined && run?.error)) && <p className="agent-error" role="alert">{session.connectionError || run?.error}</p>}
      {unsentRuns.map(failed => {
        const text = failed.pendingText;
        if (failed.state !== 'failed' || text === undefined) return null;
        return <section className="agent-request unsent-agent-message" aria-label="未发送消息" key={failed.id}>
          <strong>未发送</strong>
          {failed.error && <p role="alert">{failed.error}</p>}
          {text && <pre>{text}</pre>}
          {!!failed.pendingFiles?.length && <p>{failed.pendingFiles.map(file=>file.name).join('、')}</p>}
          <div className="agent-request-actions">
            <button type="button" className="outline-button" disabled={!canSend || busy} onClick={() => runtime?.send(session,{id:failed.id,text,files:failed.pendingFiles})}>重试</button>
            {!!text.trim() && <CopyButton text={text} label="复制未发送消息"/>}
          </div>
        </section>;
      })}
      {run?.state === 'interrupted' && <section className="chat-interrupted" role="status">
        <CircleAlert size={15}/><span>上一轮在 Draftway 退出时中断。</span>
        {canSend&&runtime&&<button type="button" className="outline-button" onClick={()=>runtime.send(session,{
          id:crypto.randomUUID(), text:'请先检查上一轮最后一步是否已经完成，再接着处理尚未完成的任务。', continuation:true,
        })}>继续</button>}
      </section>}
      {run?.state === 'cancelled' && <p className="quiet-note">本轮已停止。</p>}
      {run?.context && <details className="artifact"><summary>本轮引用的节点与材料</summary><pre className="material-text">{run.context}</pre></details>}
    </SessionTranscript>
    {keepNotice}
    {permissionError && <p className="agent-error" role="alert">{permissionError}</p>}
    {visible&&run&&<LiveRunBar run={run} session={session} store={runtime?.transcripts}/>}
    <SessionComposer key={session.id} ref={composer} dropSurface={surface} session={session} change={change} active={active&&visible} busy={busy} stopping={!!run?.stopping}
      disabled={removed||(demo?!adapter:!runtime||!!runtime.readOnly)} canSend={canSend} onSend={send} onStop={stop} queueEnabled={!demo}
      onSteer={canSteer&&runtime?(text,files,queued)=>runtime.steer(session.id,run.id,text,files,queued):undefined}
      request={!demo&&runtime&&!runtime.readOnly&&!!session.requests?.length&&session.requests.map(request=><SessionRequest key={request.id} request={request} onRespond={answer=>runtime.respond(session.id,request.id,answer)}/>)}
      options={runtime && hasModelOptions && <>
        {backend === 'claude' && <ClaudePermissionPicker mode={session.claudePermissionMode} pending={permissionPending}
          disabled={removed || !!runtime.readOnly || !session.nativeRevision} onSelect={mode=>void selectPermissionMode(mode)}/>}
        <AgentComposerOptions provider={provider} options={currentOptions?.options}
        error={currentOptions?.error ?? (runtime.readOnly ? '会话为只读' : !session.nativeRevision ? session.connectionError : undefined)}
        model={session.selectedModel} effort={session.selectedEffort} effectiveModel={session.effectiveModel} effectiveEffort={session.effectiveEffort}
        disabled={removed || !!runtime.readOnly || !session.nativeRevision}
        onSelect={(model, effort)=>change(current=>({
          ...current,
          sessions:current.sessions.map(item=>item.id===session.id ? {...item,selectedModel:model,selectedEffort:effort} : item),
        }))}
        onRetry={()=>setOptionsRetry(attempt=>attempt+1)}/>
      </>}/>
    {!demo&&(!runtime||!session.nativeRevision&&!session.connectionError)&&<p className="composer-footnote">{runtime?'正在创建会话…':'请在 Windows 版继续此会话'}</p>}
  </div>;
}
