import {describe, expect, it} from 'vitest';
import {initialWorkbench, type AgentSession, type Run} from './core';
import {collapsedActivity, nodeActivity} from './node-activity';

function fixture() {
  const state = initialWorkbench();
  const space = state.spaces[0];
  const template = space.nodes[0];
  space.nodes = ['root', 'a', 'child', 'b'].map(id => ({
    ...template, id, parentId: id === 'root' ? null : id === 'child' ? 'a' : 'root',
  }));
  function add(id: string, nodeId: string | null, status?: Run['state'], extra: Partial<AgentSession> = {}) {
    const createdAt = state.sessions.length + 10;
    const session: AgentSession = {
      id, title: id, workspaceId: space.id, nodeId, integrationId: 'codex',
      draft: '', messages: [], createdAt, unread: false, ...extra,
    };
    state.sessions.push(session);
    if (status) state.runs.push({id: 'run-' + id, sessionId: id, state: status, startedAt: createdAt, dueAt: createdAt});
    return session;
  }
  return {state, space, add, status: () => nodeActivity(state, space.id)};
}

describe('工作地图上的会话状态', () => {
  it('only surfaces actual pending, failed, running or unread sessions in this workspace', () => {
    const {add, status} = fixture();
    add('done', 'root', 'succeeded');
    add('idle', 'root');
    add('cancelled', 'root', 'cancelled');
    add('foreign', 'root', 'needs_input', {workspaceId: 'foreign'});
    add('unlinked', null, 'running');
    add('orphan', 'missing', 'failed');
    expect(Object.keys(status())).toEqual([]);
    add('unread', 'a', 'succeeded', {unread: true});
    add('disconnected', 'b', undefined, {connectionError: '连接失败'});
    add('approval', 'child', 'running', {requests: [{kind: 'approval', title: '批准操作', id: 'p', sourceId: 1, payload: {}}]});
    expect(status().a).toMatchObject({label: '待查看', count: 1});
    expect(status().b).toMatchObject({label: '异常', count: 1});
    expect(status().child).toMatchObject({label: '待输入', count: 1});
  });

  it('uses only the latest run and picks the most recent session of the highest priority', () => {
    const {state, add, status} = fixture();
    add('retry', 'a', 'failed');
    state.runs.push({id: 'retry-2', sessionId: 'retry', state: 'running', startedAt: 150, dueAt: 150});
    add('old', 'a', 'succeeded', {unread: true});
    expect(status().a).toMatchObject({label: '运行中', sessionId: 'retry', count: 1});
    add('paused', 'a', undefined, {queuePaused: true, queuedMessages: [{id: 'q', text: 'pending'}]});
    expect(status().a.label).toBe('队列暂停');
    add('broken', 'a', 'interrupted');
    expect(status().a.label).toBe('异常');
    add('approval', 'a', 'needs_input');
    add('approval-2', 'a', 'needs_input');
    expect(status().a).toMatchObject({label: '待输入', count: 2, sessionId: 'approval-2'});
    expect(status().a.entries).toHaveLength(6);
  });

  it('deduplicates direct links, updates and nested collapsed branches without contaminating other tabs', () => {
    const {add, space, status} = fixture();
    add('shared', 'a', 'running', {linkedNodeIds: ['a', 'child', 'b']});
    add('update-only', null, 'needs_input');
    add('foreign', null, 'failed', {workspaceId: 'foreign'});
    space.nodes[2].updates = ['shared', 'update-only', 'update-only', 'foreign', 'deleted']
      .map((sessionId, i) => ({sessionId, id: String(i), at: i, text: ''}));
    const direct = status();
    expect(direct.root).toBeUndefined();
    expect(direct.a).toMatchObject({sessionId: 'shared', count: 1});
    expect(direct.child.entries).toHaveLength(2);
    const folded = collapsedActivity(space.nodes, ['a', 'root'], direct)!;
    expect(folded.root).toMatchObject({sessionId: 'update-only', label: '待输入', count: 1});
    expect(folded.root.entries).toHaveLength(2);
    expect(folded.a.entries).toHaveLength(2);
    expect(folded.b).toBe(direct.b);
    expect(collapsedActivity(space.nodes, [], direct)).toBe(direct);
    expect(direct.root).toBeUndefined();
    expect(direct.a.label).toBe('运行中');
    expect(collapsedActivity(space.nodes, ['root'])).toBeUndefined();
  });
});
