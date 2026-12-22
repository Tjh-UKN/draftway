import {beforeEach, describe, expect, it, vi} from 'vitest';
import {invoke} from '@tauri-apps/api/core';
import {beginNativeSend, mergeNativeSession, type NativeSession} from './agent-state';
import {canStartQueuedMessage, resumeChatQueue} from './chat-queue';
import {initialWorkbench, parseWorkbench, type WorkbenchState} from './core';
import {durableWorkbench} from './persistence';
import {assignTasks, taskTitle, type Assignment} from './session-work';
import {prepareTrees, treeApply, treeDiff, treeRemove, treeReview, type RepoProbe} from './worktrees';

vi.mock('@tauri-apps/api/core', () => ({invoke: vi.fn(), isTauri: () => false}));

const probe: RepoProbe = {
  git: true, root: 'C:/project', head: 'a'.repeat(40), branch: 'main', tracked: 2, untracked: 1,
};
const tasks: Assignment[] = [
  {id:'worker-a', runId:'run-a', backend:'codex', label:'输入处理\n细节', text:'共同要求\n\n检查输入处理'},
  {id:'worker-b', runId:'run-b', backend:'pi', label:'验证输出', text:'共同要求\n\n验证输出'},
];
const [first, second] = tasks;

function prepared(task: Assignment, revision = 1, removed = false): NativeSession {
  const cwd = 'C:/worktrees/' + task.id;
  return {
    id:task.id, workspaceId:'design', nodeId:null, backend:task.backend, cwd,
    title:taskTitle(task, tasks.indexOf(task)), sourceId:null, createdAt:100, revision,
    messages:[], runs:[], requests:[], error:null,
    worktree:{
      id:task.id, root:probe.root, cwd, branch:'draftway/'+task.id, base:probe.head,
      mode:'head', batch:'batch-1', removed,
    },
  };
}

function assign(send = true) {
  const state = initialWorkbench();
  state.spaces.find(space => space.id === 'design')!.cwd = probe.root;
  return assignTasks(state, 'design', tasks, true, send, 100);
}

const reload = (state:WorkbenchState) => parseWorkbench(JSON.parse(JSON.stringify(durableWorkbench(state))));
const ready = (state:WorkbenchState, task:Assignment) => canStartQueuedMessage(state, task.id, task.runId);

describe('worktree IPC', () => {
  beforeEach(() => {vi.mocked(invoke).mockReset();});

  it('keeps a validated node binding when merging the prepared records and restoring after restart',async()=>{
    const start=initialWorkbench();
    const records=tasks.map(task=>({...prepared(task),nodeId:'act'}));
    vi.mocked(invoke).mockResolvedValueOnce(records);
    const created=await prepareTrees(start.spaces[0],tasks,'head',probe,'act');
    expect(invoke).toHaveBeenCalledWith('worktree_prepare', expect.objectContaining({nodeId:'act'}));
    let next=assignTasks(start,'design',tasks,true,true,100,'act');
    for(const record of created)next=mergeNativeSession(next,record,true,false);
    expect(reload(next).sessions.map(item=>item.nodeId)).toEqual(['act','act']);
  });

  it.each(['head','tracked'] as const)('prepares %s at the inspected commit and sends only worker metadata', async mode => {
    const space = {...initialWorkbench().spaces[0], cwd:mode==='head'?undefined:probe.root};
    const records = [prepared(first), prepared(second)];
    vi.mocked(invoke).mockResolvedValueOnce(records);
    await expect(prepareTrees(space, tasks, mode, probe)).resolves.toEqual(records);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith('worktree_prepare', {
      workspaceId:space.id, cwd:space.cwd??null, mode, head:probe.head,
      workers:[
        {id:first.id, backend:'codex', title:'1 · 输入处理'},
        {id:second.id, backend:'pi', title:'2 · 验证输出'},
      ],
    });
  });

  it('does not request isolated sessions without a valid baseline or in shared mode', () => {
    const space = initialWorkbench().spaces[0];
    expect(() => prepareTrees(space, tasks, 'shared', probe)).toThrow();
    expect(() => prepareTrees(space, tasks, 'head')).toThrow();
    expect(() => prepareTrees(space, tasks, 'tracked', {...probe,git:false})).toThrow();
    expect(() => prepareTrees(space, tasks, 'head', {...probe,head:''})).toThrow();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('propagates a rejected baseline without silently retrying in the shared directory', async () => {
    vi.mocked(invoke).mockRejectedValueOnce(new Error('HEAD changed'));
    await expect(prepareTrees(initialWorkbench().spaces[0], tasks, 'head', probe)).rejects.toThrow('HEAD changed');
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('binds diff, apply and removal to the selected session and reviewed digest', async () => {
    const {id} = second;
    const path = 'src/有 空格.ts';
    vi.mocked(invoke).mockResolvedValueOnce({digest:'reviewed'});
    const {digest} = await treeReview(id);
    await treeDiff(id, path, digest);
    await treeApply(id, digest);
    await treeRemove(id, digest);
    expect(vi.mocked(invoke).mock.calls).toEqual([
      ['worktree_review',{id}], ['worktree_diff',{id,path,digest}],
      ['worktree_apply',{id,digest}], ['worktree_remove',{id,digest}],
    ]);
  });
});

describe('isolated parallel tasks', () => {
  it('binds out-of-order acknowledgements to their own queues and directories', () => {
    const pending = assign();
    expect(ready(pending, first)).toBe(false);
    expect(ready(pending, second)).toBe(false);
    const partial = mergeNativeSession(pending, prepared(second));
    expect(ready(partial, second)).toBe(true);
    expect(ready(partial, first)).toBe(false);
    const state = mergeNativeSession(partial, prepared(first));
    expect(state.sessions).toHaveLength(2);
    for (const task of tasks) {
      const record = prepared(task);
      expect(state.sessions.find(session => session.id === task.id)).toMatchObject({
        cwd:record.cwd, worktree:record.worktree, integrationId:task.backend,
        draft:'', queuedMessages:[{id:task.runId,text:task.text}],
      });
      expect(ready(state, task)).toBe(true);
    }
    expect(state.spaces.find(space => space.id === 'design')?.cwd).toBe(probe.root);
    expect(canStartQueuedMessage(state, first.id, second.runId)).toBe(false);
    const started = beginNativeSend(state, first.id, first.runId, first.text, 200, false, [], true);
    expect(ready(started, first)).toBe(false);
    expect(ready(started, second)).toBe(true);
    expect(started.sessions[0].cwd).toBe(prepared(first).cwd);
  });

  it('preserves unsent drafts and isolated locations across an ordinary reload', () => {
    let state = assign(false);
    for (const task of tasks) state = mergeNativeSession(state, prepared(task));
    const saved = reload(state);
    for (const task of tasks) {
      const session = saved.sessions.find(row => row.id === task.id)!;
      expect(session).toMatchObject({draft:task.text,cwd:prepared(task).cwd,worktree:prepared(task).worktree});
      expect(session.queuedMessages).toBeUndefined();
      expect(session.nativeRevision).toBeUndefined();
    }
  });

  it('requires both native rehydration and explicit resume before dispatching a saved queue', () => {
    const saved = reload(mergeNativeSession(assign(), prepared(first)));
    expect(saved.sessions[0].queuePaused).toBe(true);
    expect(ready(resumeChatQueue(saved, first.id), first)).toBe(false);
    const hydrated = mergeNativeSession(saved, prepared(first, 2));
    expect(ready(hydrated, first)).toBe(false);
    expect(ready(resumeChatQueue(hydrated, first.id), first)).toBe(true);
    const received = prepared(first, 3);
    received.runs = [{id:first.runId,state:'succeeded',startedAt:201,finishedAt:205,error:null}];
    const confirmed = mergeNativeSession(hydrated, received);
    expect(confirmed.sessions[0].queuedMessages).toEqual([]);
    expect(ready(resumeChatQueue(confirmed, first.id), first)).toBe(false);
  });

  it('blocks queued and direct sends after removal, including stale updates and a restart', () => {
    const active = mergeNativeSession(assign(), prepared(first));
    expect(ready(active, first)).toBe(true);
    const removed = mergeNativeSession(active, prepared(first, 2, true));
    expect(mergeNativeSession(removed, prepared(first))).toBe(removed);
    const saved = reload(removed);
    expect(saved.sessions[0].worktree?.removed).toBe(true);
    const resumed = resumeChatQueue(mergeNativeSession(saved, prepared(first, 2, true)), first.id);
    for (const state of [removed, resumed]) {
      expect(state.sessions[0].queuedMessages).toEqual([{id:first.runId,text:first.text}]);
      expect(ready(state, first)).toBe(false);
      expect(beginNativeSend(state, first.id, first.runId, first.text, 300, false, [], true)).toBe(state);
      expect(beginNativeSend(state, first.id, 'direct', '继续', 300)).toBe(state);
    }
  });
});
