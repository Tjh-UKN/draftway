import {describe, expect, it} from 'vitest';
import {batchDraft, batchFiles, canSummarizeBatch, createHubSearch, filterBatches, hubBatches, hubSessions, inHubFilter} from './agent-hub';
import {initialWorkbench, type AgentSession, type Run} from './core';

function fixture() {
  const state = initialWorkbench();
  const session = (id: string, workspaceId = 'a'): AgentSession => ({
    id, workspaceId, nodeId: null, title: '会话' + id, messages: [], integrationId: 'codex',
    draft: '', createdAt: 1, unread: false,
  });
  state.spaces = [{...state.spaces[0], id: 'a', name: '研发'}, {...state.spaces[0], id: 'b', name: '设计'}];
  state.sessions = [
    session('done'), session('quiet'), session('busy'), session('blocked', 'b'), session('broken'),
  ];
  const run = (id: string, state: Run['state'], at: number): Run => ({
    id: id + at, sessionId: id, state, startedAt: at, dueAt: at,
  });
  state.runs = [
    run('busy', 'failed', 4), run('busy', 'running', 5), run('blocked', 'needs_input', 3),
    run('broken', 'failed', 6), run('done', 'succeeded', 8),
  ];
  state.sessions[0].unread = true;
  state.sessions[3].messages = [
    {id: 'first', role: 'user', text: '', at: 2, files: [{kind: 'reference', path: '/docs/UI[0].md', name: 'UI[0].md'}]},
    {id: 'second', role: 'assistant', text: '准备检查 UI[0].md', at: 3},
  ];
  return state;
}

describe('Agent 总览', () => {
  it('ranks the latest state of each session and keeps unread independent', () => {
    const state = fixture();
    const rows = createHubSearch('')(hubSessions(state), '');
    expect(rows.map(row => row.entry.session.id)).toEqual(['blocked', 'broken', 'busy', 'done', 'quiet']);
    expect(rows.filter(row => inHubFilter(row, 'running')).map(row => row.entry.session.id)).toEqual(['busy']);
    expect(rows.filter(row => inHubFilter(row, 'unread')).map(row => row.entry.session.id)).toEqual(['done']);
  });
  it('includes disconnected sessions and highlights pending requests even without a run', () => {
    const state = fixture();
    state.sessions[0].connectionError = '连接已断开';
    state.sessions[1].requests = [{id: 'req', title: '允许写入？', kind: 'approval', sourceId: 'test', payload: {}}];
    const entries = hubSessions(state);
    expect(entries.find(entry => entry.session.id === 'quiet')).toMatchObject({status: 'input', preview: '允许写入？'});
    expect(entries.find(entry => entry.session.id === 'done')).toMatchObject({status: 'error', preview: '连接已断开'});
  });
  it('previews the active public operation without exposing private thinking or tool output', () => {
    const state = fixture();
    state.runs[1].activity = [
      {id: '1', kind: 'thinking', title: 'private', detail: 'private', status: 'running'},
      {id: '2', kind: 'files', title: '读取文件', subject: 'app.ts', output: 'private', status: 'running'},
    ];
    expect(hubSessions(state).find(entry => entry.session.id === 'busy')?.preview).toBe('读取文件 · app.ts');
  });
  it('returns individual source messages including file-only prompts and literal punctuation', () => {
    const state = fixture();
    const search = createHubSearch(' ui[0].MD ');
    const entries = hubSessions(state);
    expect(search(entries, '').map(row => row.hit?.message.id)).toEqual(['second', 'first']);
    expect(search(entries, 'a')).toEqual([]);
    expect(search(entries, 'b')[1].hit?.snippet).toBe('UI[0].md');
    const session = state.sessions[3];
    session.messages[1] = {...session.messages[1], text: '替换内容'};
    expect(search(hubSessions(state), '')).toHaveLength(1);
  });
  it('locates sessions by workspace or title and leaves their reading positions alone', () => {
    const entries = hubSessions(fixture());
    for (const query of ['设计', '会话blocked']) {
      const results = createHubSearch(query)(entries, '');
      expect(results).toHaveLength(1);
      expect(results[0].entry.session.id).toBe('blocked');
      expect(results[0].hit).toBeUndefined();
    }
  });
});

function batchFixture() {
  const state = fixture();
  const [done, quiet, busy, blocked, failed] = state.sessions;
  for (const [i, session] of [done, quiet, busy, failed].entries()) {
    session.parallelBatch = 'client-id';
    session.worktree = {
      id: session.id, batch: 'native-id', branch: 'draftway/' + session.id, mode: 'head',
      cwd: 'C:/worktrees/' + session.id, root: 'C:/src', base: '01234567',
    };
    session.title = (i + 1) + ' · 任务' + i;
    session.createdAt = 3;
    session.draft = '修复图表\n\n子任务 ' + i;
  }
  done.messages = [{id: 'u', role: 'user', text: '修复图表\n\n图形排版', at: 4}];
  quiet.queuedMessages = [{id: 'q', text: '修复图表\n\n检验导出'}];
  quiet.draft = '';
  quiet.queuePaused = true;
  blocked.parallelBatch = 'shared-id';
  blocked.createdAt = 12;
  return state;
}

describe('并行批次', () => {
  it('only offers a summary when at least one latest turn has a non-blank reply', () => {
    const batch = hubBatches(hubSessions(batchFixture()))[1];
    const first = batch.members[0].session;
    expect(canSummarizeBatch(batch)).toBe(false);
    first.messages.push({id: 'old', role: 'assistant', text: '已过时', at: 6},
      {id: 'again', role: 'user', text: '复核', at: 7},
      {id: 'blank', role: 'assistant', text: '  \n', at: 8});
    expect(canSummarizeBatch(batch)).toBe(false);
    first.messages.push({id: 'new', role: 'assistant', text: '已确认', at: 9});
    expect(canSummarizeBatch(batch)).toBe(true);
    expect(batchDraft(batch)).toContain('已确认');
    expect(batchDraft(batch)).not.toContain('已过时');
  });
  it('keeps ordinary sessions out, groups by native batch, and preserves assignment order as priorities change', () => {
    expect(hubBatches(hubSessions(fixture()))).toEqual([]);
    const state = batchFixture();
    const batches = hubBatches(hubSessions(state));
    expect(batches.map(b => b.id)).toEqual(['shared-id', 'native-id']);
    const isolated = batches[1];
    expect(isolated.title).toBe('修复图表');
    expect(isolated.members.map(m => m.session.id)).toEqual(['done', 'quiet', 'busy', 'broken']);
    expect(isolated.members.map(m => m.status)).toEqual(['done', 'input', 'running', 'error']);
    state.runs[1].state = 'succeeded';
    expect(hubBatches(hubSessions(state))[1].members.map(m => m.session.id)).toEqual(['done', 'quiet', 'busy', 'broken']);
  });
  it('retains peers when a prompt, queued instruction, branch or workspace matches', () => {
    const batches = hubBatches(hubSessions(batchFixture()));
    for (const term of ['图形排版', '检验导出', 'Draftway/Quiet', '研发']) {
      expect(filterBatches(batches, '', term)).toEqual([batches[1]]);
    }
    expect(filterBatches(batches, 'b', '检验导出')).toEqual([]);
    expect(filterBatches(batches, 'b', '  ')).toEqual([batches[0]]);
  });
  it('counts a Windows path once per worker, excluding removed trees, foreign workers and failed checks', () => {
    const state = batchFixture();
    state.sessions[1].worktree!.removed = true;
    const isolated = hubBatches(hubSessions(state))[1];
    const files = batchFiles(isolated, [
      {id: 'done', paths: ['src/App.ts', 'SRC/app.ts', 'docs/图表.md']},
      {id: 'busy', paths: ['src\\app.ts', 'worker.ts']},
      {id: 'quiet', paths: ['worker.ts']},
      {id: 'blocked', paths: ['worker.ts']},
      {id: 'broken', paths: ['worker.ts'], error: '无法读取目录'},
    ]);
    expect(files.overlaps).toEqual([{path: 'src/App.ts', owners: ['done', 'busy']}]);
    expect(files.total).toBe(3);
    expect([...files.counts]).toEqual([['done', 2], ['busy', 2]]);
    expect([...files.errors]).toEqual([['broken', '无法读取目录']]);
    expect(batchFiles(isolated, []).errors.size).toBe(3);
  });
});

it('summarizes just the most recent turn, distinguishes pending work and preserves space for all members', () => {
  const batch=hubBatches(hubSessions(batchFixture()))[1];
  const [first, second, third]=batch.members;
  first.session.messages.push({id:'old',at:10,role:'assistant',text:'已失效结论'},
    {id:'next',at:11,role:'user',text:'检查当前分支'});
  first.session.draft='请勿搬运未发送的后续草稿';
  third.session.messages=[{id:'q1',at:12,role:'user',text:'核查证据'},{id:'r1',at:13,role:'assistant',text:'新发现'+'🐈'.repeat(25000)}];
  const draft=batchDraft(batch);
  expect(draft).not.toContain('已失效结论');
  expect(draft).not.toContain(first.session.draft);
  expect(draft).toContain('检查当前分支');
  expect(draft).toContain('暂无文字回复');
  expect(draft).toContain(second.session.queuedMessages![0].text);
  expect(draft).toContain('新发现');
  expect(draft).toContain('…（节选）');
  expect(draft).not.toContain('�');
  expect(draft).not.toContain('C:/worktrees');
  for (const member of batch.members) expect(draft).toContain(member.session.title);
  expect(draft.length).toBeLessThanOrEqual(20000);
});
