// This is a Vite-only test entry. No Workbench, native runtime, real paths or persistence.
import {useState} from 'react';
import {createRoot} from 'react-dom/client';
import {mockIPC} from '@tauri-apps/api/mocks';
import {AgentRuntimeContext, type AgentRuntime} from '../src/next/NativeAgents';
import {AgentHub} from '../src/next/AgentHub';
import {ParallelTasks} from '../src/next/ParallelTasks';
import {WorktreeReview} from '../src/next/WorktreeReview';
import {prepareTrees, type Isolation, type RepoProbe, type TreeReview, type WorktreeInfo} from '../src/next/worktrees';
import {assignTasks, type Assignment} from '../src/next/session-work';
import {createWorkspace, initialWorkbench, type WorkbenchState} from '../src/next/core';
import {beginNativeSend, mergeNativeSession, type NativeSession} from '../src/next/agent-state';
import {initializeAppearance} from '../src/appearance';
import '../src/appearance.css';
import '../src/next/shell.css';
import '../src/next/workspace-chrome.css';
import '../src/next/work-review.css';

initializeAppearance();
const space={...createWorkspace('并行验证','blank'),id:'mock-workspace',cwd:'X:/mock/original'};
const base={...initialWorkbench(),activeId:space.id,spaces:[space]};
const probe:RepoProbe={git:true,root:space.cwd,head:'abcd1234'.repeat(5),branch:'main',tracked:2,untracked:1};
const runtime={backends:['codex','pi'].map(id=>({id,available:true,detail:'fixture'}))} as AgentRuntime;
const trees=new Map<string,NativeSession&{worktree:WorktreeInfo}>();
const changes:Record<string,{paths:string[];digest:string;appliedCount:number}>={};
const mock={
  probe,changes,failProbe:true,conflict:'模拟同一行改动',clean:false,opened:'',scanError:'',
  failApply:true,failPrepare:undefined as undefined|(()=>void),
  calls:[] as {cmd:string;args:unknown}[],starts:[] as {id:string;text:string;cwd:string}[],
};
Object.assign(window,{worktreeTest:mock});

mockIPC(async(cmd,params)=>{
  mock.calls.push({cmd,args:structuredClone(params)});
  const args=params as {id:string;path:string;paths?:string[];batch:string;digest:string;mode:'tracked'|'head';head:string;workers:Pick<NativeSession,'id'|'title'|'backend'>[]};
  if(cmd==='worktree_probe'){
    if(mock.failProbe){mock.failProbe=false;throw Error('模拟探测错误');}
    return {...probe};
  }
  if(cmd==='worktree_prepare'){
    if(mock.calls.filter(call=>call.cmd===cmd).length===1){
      await new Promise<void>(resolve=>{mock.failPrepare=resolve;});
      throw Error('模拟创建失败');
    }
    return args.workers.map((worker,index)=>{
      const cwd='X:/mock/isolated-'+index;
      const item:NativeSession&{worktree:WorktreeInfo}={
        ...worker,cwd,nodeId:null,workspaceId:space.id,createdAt:10+index,sourceId:null,revision:1,
        messages:[],runs:[],requests:[],error:null,worktree:{
          id:worker.id,cwd,root:space.cwd,branch:'test/agent-'+index,base:args.head,mode:args.mode,batch:'batch-a',
        },
      };
      trees.set(worker.id,item);
      changes[worker.id]={paths:['shared.ts',index===0?'model.ts':'verify.ts'],digest:'v1',appliedCount:0};
      return item;
    });
  }
  if(cmd==='worktree_batch_changes'){
    return [...trees.values()].filter(record=>record.worktree.batch===args.batch&&!record.worktree.removed)
      .map(({id})=>id===mock.scanError?{id,paths:[],error:'模拟目录不可用'}:{id,paths:[...changes[id].paths]});
  }
  const item=trees.get(args.id);
  if(!item)throw Error('Unexpected fixture command '+cmd);
  const current=changes[args.id];
  const selected=args.paths??current.paths;
  if(args.paths&&(!selected.length||new Set(selected).size!==selected.length||selected.some(path=>!current.paths.includes(path)))){
    throw Error('模拟审查路径不合法');
  }
  const conflict=selected.includes('shared.ts')?mock.conflict:'';
  if(cmd==='worktree_review'){
    const peers=[...trees.values()].filter(record=>record.id!==args.id&&!record.worktree.removed);
    return {
      files:current.paths.map(path=>({path,status:path==='shared.ts'?'M':'A',
        overlaps:peers.filter(({id})=>changes[id].paths.includes(path)).map(({id})=>id)})),
      head:probe.head,conflict,clean:mock.clean,digest:current.digest,
      applied:current.appliedCount>0&&!current.paths.length,appliedCount:current.appliedCount,
      baseline:current.appliedCount?'checkpoint'+current.appliedCount:probe.head,
    } satisfies TreeReview;
  }
  if(args.digest!==current.digest)throw Error('模拟过期差异');
  if(cmd==='worktree_diff')return '@@ -1 +1 @@\n-previous\n+'+item.worktree.branch+' / '+args.path;
  if(cmd==='worktree_apply'){
    if(conflict||!selected.length)throw Error('模拟冲突或空补丁');
    if(mock.failApply){mock.failApply=false;throw Error('模拟应用失败');}
    current.paths=current.paths.filter(path=>!selected.includes(path));
    current.appliedCount++;
    current.digest+='.next';
    return;
  }
  if(cmd==='worktree_remove'){
    trees.set(args.id,{...item,revision:item.revision+1,worktree:{...item.worktree,removed:true}});
    return;
  }
  throw Error('Unexpected fixture command '+cmd);
});

function Fixture(){
  const [state,setState]=useState<WorkbenchState>(base);
  const [panel,setPanel]=useState('launch');
  const [guard,setGuard]=useState<'readOnly'|'running'|'needs_input'|'queued'|''>('');
  Object.assign(mock,{setGuard});
  const shown:WorkbenchState={...state,
    runs:state.runs.map(run=>run.sessionId===panel&&(guard==='running'||guard==='needs_input')?{...run,state:guard}:run),
    sessions:state.sessions.map(item=>item.id===panel&&guard==='queued'?{...item,queuedMessages:[{id:'pending',text:'稍后执行'}]}:item),
  };
  const session=shown.sessions.find(item=>item.id===panel);
  async function launch(tasks:Assignment[],send:boolean,mode:Isolation,source?:RepoProbe){
    const records=await prepareTrees(space,tasks,mode,source);
    let next=assignTasks(base,space.id,tasks,true,send,10);
    for(const record of records){
      next=mergeNativeSession(next,record);
      const current=next.sessions.find(item=>item.id===record.id)!;
      const queued=current.queuedMessages?.[0];
      if(!queued)continue;
      next=beginNativeSend(next,record.id,queued.id,queued.text,21,false,[],true);
      const run=next.runs.find(item=>item.id===queued.id);
      if(!run||run.state!=='running')throw Error('未启动排队任务');
      mock.starts.push({id:record.id,text:queued.text,cwd:current.cwd!});
      const finished:NativeSession&{worktree:WorktreeInfo}={...trees.get(record.id)!,revision:2,
        messages:[{id:run.id+'-user',at:21,text:queued.text,role:'user'}],
        runs:[{id:run.id,state:'succeeded',startedAt:21,finishedAt:22,error:null}]};
      trees.set(record.id,finished);
      next=mergeNativeSession(next,finished);
    }
    // A newer shared batch makes deep-link selection observable and exercises
    // grouping for sessions with no Git metadata. These remain local drafts.
    const drafts=tasks.map((task,index)=>({...task,id:'draft-'+index,runId:'draft-run-'+index,
      text:'草稿预研',label:'草稿预研'}));
    setState(assignTasks(next,space.id,drafts,false,false,30));
    setPanel('');
  }
  return <AgentRuntimeContext.Provider value={{...runtime,readOnly:guard==='readOnly'}}>
    {panel==='launch'&&<ParallelTasks space={space} onLaunch={launch} onClose={()=>setPanel('')}/>}
    <button onClick={()=>setPanel('hub')}>查看总览</button>
    <button onClick={()=>setPanel('batch')}>返回批次</button>
    {(panel==='hub'||panel==='batch')&&<AgentHub state={shown} initialBatch={panel==='batch'?'batch-a':undefined}
      onOpen={id=>{mock.opened=id;setPanel('');}} onTreeReview={setPanel} onClose={()=>setPanel('')}/>}
    {state.sessions.filter(item=>item.worktree).map((item,i)=><button key={item.id} onClick={()=>setPanel(item.id)}>查看方案 {i+1}</button>)}
    {session&&<WorktreeReview session={session} state={shown} onPeer={setPanel} onClose={()=>setPanel('')} onRemoved={()=>{
      const updated=mergeNativeSession(state,trees.get(session.id)!);
      if(beginNativeSend(updated,session.id,'should-not-send','已移除',25)!==updated)throw Error('已移除工作树仍可发送');
      setState(updated);
      setPanel('');
    }}/>}
  </AgentRuntimeContext.Provider>;
}
createRoot(document.getElementById('root')!).render(<Fixture/>);
