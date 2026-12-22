import {invoke} from '@tauri-apps/api/core';
import type {NativeSession} from './agent-state';
import {taskTitle, type Assignment} from './session-work';
import type {Workspace} from './core';

export type Isolation='shared'|'head'|'tracked';
export interface RepoProbe {git:boolean;root:string;head:string;branch:string;tracked:number;untracked:number;reason?:string}
export interface WorktreeInfo {
  id:string;branch:string;root:string;cwd:string;base:string;mode:'head'|'tracked';batch:string;removed?:boolean;appliedCount?:number;
}
export interface TreeReview {
  files:{path:string;status:string;overlaps:string[]}[];digest:string;clean:boolean;applied:boolean;appliedCount?:number;baseline?:string;conflict?:string;head:string;warning?:string;
}
export function prepareTrees(space:Workspace,tasks:Assignment[],mode:Isolation,probe?:RepoProbe,nodeId:string|null=null){
  if(!probe?.git||!probe.head||mode==='shared')throw Error('请重新检测 Git 仓库。');
  return invoke<NativeSession[]>('worktree_prepare',{
    workspaceId:space.id,cwd:space.cwd??null,mode,head:probe.head,...(nodeId?{nodeId}:{}),
    workers:tasks.map((task,i)=>({id:task.id,backend:task.backend,title:taskTitle(task,i)})),
  });
}
export interface BatchChange {id:string;paths:string[];error?:string}
export const batchChanges=(batch:string)=>invoke<BatchChange[]>('worktree_batch_changes',{batch});
export const treeReview=(id:string,paths?:string[])=>invoke<TreeReview>('worktree_review',paths===undefined?{id}:{id,paths});
export const treeDiff=(id:string,path:string,digest:string)=>invoke<string>('worktree_diff',{id,path,digest});
export const treeApply=(id:string,digest:string,paths?:string[])=>invoke<void>('worktree_apply',paths===undefined?{id,digest}:{id,digest,paths});
export const treeRemove=(id:string,digest:string)=>invoke<void>('worktree_remove',{id,digest});
