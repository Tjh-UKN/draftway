import {sessionNodeIds, type AgentSession, type Run, type WorkbenchState} from './core';
import type {MindNode} from './model';

const labels = {
  input: '待输入', error: '异常', paused: '队列暂停', running: '运行中', unread: '待查看',
};
type Kind = keyof typeof labels;
const priority: Record<Kind, number> = {input: 0, error: 1, paused: 2, running: 3, unread: 4};
type Activity = {sessionId: string; title: string; kind: Kind; at: number};
export type NodeActivity = {
  sessionId: string; kind: Kind; label: string; count: number; description: string; entries: Activity[];
};

function status(session: AgentSession, latest?: Run): Kind | undefined {
  if (session.worktree?.removed) return session.unread ? 'unread' : undefined;
  if (session.requests?.length || latest?.state === 'needs_input') return 'input';
  if (session.connectionError || latest?.state === 'failed' || latest?.state === 'interrupted') return 'error';
  if (latest?.state === 'running') return 'running';
  if (session.queuePaused && session.queuedMessages?.length) return 'paused';
  if (session.unread) return 'unread';
}

function summarize(entries: Activity[]): NodeActivity {
  entries.sort((a, b) => priority[a.kind] - priority[b.kind] || b.at - a.at || a.sessionId.localeCompare(b.sessionId));
  const top = entries[0];
  const counts = new Map<Kind, number>();
  for (const {kind} of entries) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  const summary = [...counts].map(([kind, count]) => labels[kind] + ' ' + count).join(' · ');
  return {
    sessionId: top.sessionId, kind: top.kind, label: labels[top.kind], count: counts.get(top.kind)!,
    description: summary + '。打开「' + top.title + '」', entries,
  };
}

// Match the inspector's three association sources, including historical updates.
export function nodeActivity(state: WorkbenchState, workspaceId: string): Record<string, NodeActivity> {
  const nodes = state.spaces.find(space => space.id === workspaceId)?.nodes ?? [];
  const latest = new Map(state.runs.map(run => [run.sessionId, run]));
  const active = new Map<string, Activity>();
  const linked = new Map<string, Set<string>>();
  for (const session of state.sessions) {
    if (session.workspaceId !== workspaceId) continue;
    const run = latest.get(session.id);
    const kind = status(session, run);
    if (!kind) continue;
    const at = Math.max(run?.startedAt ?? 0, session.messages.at(-1)?.at ?? session.createdAt);
    active.set(session.id, {sessionId: session.id, kind, title: session.title, at});
    for (const id of sessionNodeIds(session)) {
      const ids = linked.get(id) ?? new Set<string>();
      ids.add(session.id);
      linked.set(id, ids);
    }
  }
  const result: Record<string, NodeActivity> = Object.create(null);
  for (const node of nodes) {
    const ids = linked.get(node.id) ?? new Set<string>();
    for (const {sessionId} of node.updates ?? []) {
      if (sessionId && active.has(sessionId)) ids.add(sessionId);
    }
    if (ids.size) result[node.id] = summarize([...ids].map(id => active.get(id)!));
  }
  return result;
}

// Collapse is per map tab. Never merge results back into the workspace-wide index.
export function collapsedActivity(nodes: MindNode[], collapsed: string[], direct?: Record<string, NodeActivity>) {
  if (!direct || !collapsed.length) return direct;
  const result: Record<string, NodeActivity> = Object.assign(Object.create(null), direct);
  const children = new Map<string, string[]>();
  for (const {id, parentId} of nodes) {
    if (!parentId) continue;
    const ids = children.get(parentId) ?? [];
    ids.push(id);
    children.set(parentId, ids);
  }
  for (const root of collapsed) {
    const sessions = new Map<string, Activity>();
    const branch = new Set([root]);
    for (const id of branch) {
      for (const child of children.get(id) ?? []) branch.add(child);
      for (const item of direct[id]?.entries ?? []) sessions.set(item.sessionId, item);
    }
    if (sessions.size) result[root] = summarize([...sessions.values()]);
  }
  return result;
}
