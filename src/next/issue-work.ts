import {normalizeIssueUrl, type DisplayedIssue} from '../plugins/issue-board/model';
import {createMapNode, createSession, updateWorkspace, type AgentSession, type WorkbenchState, type Workspace} from './core';
import {nodeMaterialLimit, type NodeMaterial} from './material-target';
import {isTask, type MindNode} from './model';
import {boundedText} from './text';

export type IssueLink = {
  kind: 'node' | 'session';
  workspaceId: string;
  workspaceName: string;
  id: string;
  title: string;
};

function issueSource(issue: DisplayedIssue) {
  const url = normalizeIssueUrl(issue.url);
  if (!url) throw Error('这条 Issue 的原帖地址无效。');
  const repository = new URL(url).pathname.split('/').slice(1, -2).join('/');
  const heading = `${repository} #${issue.number} · ${issue.title.replace(/\s+/g, ' ').trim()}`.replace(/ · $/, '');
  return {url, title: boundedText(heading, 120)};
}

function issueKey(target: string | undefined) {
  if (!target || !/^https?:/i.test(target.trimStart())) return undefined;
  return normalizeIssueUrl(target)?.toLowerCase();
}

function nodeHasIssue(node: MindNode, key: string) {
  return node.materials?.some(material => issueKey(material.target) === key);
}

export function indexIssueLinks(spaces: readonly Workspace[], sessions: readonly AgentSession[]) {
  const index = new Map<string, IssueLink[]>();
  const workspaces = new Map(spaces.map(space => [space.id, space.name]));
  function addLink(key: string, link: IssueLink) {
    const links = index.get(key);
    if (links) links.push(link);
    else index.set(key, [link]);
  }
  for (const space of spaces) {
    for (const node of space.nodes) {
      const keys = new Set(node.materials?.map(material => issueKey(material.target)));
      for (const key of keys) {
        if (key) addLink(key, {kind: 'node', workspaceId: space.id, workspaceName: space.name, id: node.id, title: node.title});
      }
    }
  }
  for (const session of sessions) {
    const workspaceName = workspaces.get(session.workspaceId);
    const key = issueKey(session.issueUrl);
    if (workspaceName && key) {
      addLink(key, {kind: 'session', workspaceId: session.workspaceId, workspaceName, id: session.id, title: session.title});
    }
  }
  return (issue: DisplayedIssue): readonly IssueLink[] => index.get(issueKey(issue.url) ?? '') ?? [];
}

export function createIssueTask(state: WorkbenchState, issue: DisplayedIssue, workspaceId: string, id: string) {
  const source = issueSource(issue);
  const workspace = state.spaces.find(space => space.id === workspaceId);
  const root = workspace?.nodes.find(node => node.kind === 'root');
  if (!workspace || !root) throw Error('目标工作区已移除。');
  const existing = workspace.nodes.find(node => node.parentId && isTask(node) && nodeHasIssue(node, source.url.toLowerCase()));
  if (existing) return {state, nodeId: existing.id};

  const created = createMapNode(state, workspaceId, root.id, id, null);
  if (created === state) throw Error('无法添加任务，请检查地图是否已满。');
  return {nodeId: id, state: updateWorkspace(created, workspaceId, space => ({
    ...space,
    nodes: space.nodes.map(node => node.id !== id ? node : {
      ...node, title: source.title, task: true, materials: [{id, title: '原帖 · ' + source.title, target: source.url}],
    }),
  }))};
}

export function linkIssueNode(state: WorkbenchState, issue: DisplayedIssue, workspaceId: string, nodeId: string, materialId: string) {
  const source = issueSource(issue);
  const node = state.spaces.find(space => space.id === workspaceId)?.nodes.find(node => node.id === nodeId);
  if (!node) throw Error('目标节点已移除。');
  if (nodeHasIssue(node, source.url.toLowerCase())) return state;
  const materials = node.materials ?? [];
  if (materials.length >= nodeMaterialLimit) throw Error('该节点的素材已满。');
  const material: NodeMaterial = {id: materialId, title: '原帖 · ' + source.title, target: source.url};
  return updateWorkspace(state, workspaceId, space => ({
    ...space, nodes: space.nodes.map(item => item.id === nodeId ? {...item, materials: [...materials, material]} : item),
  }));
}

export function createIssueSession(state: WorkbenchState, issue: DisplayedIssue, workspaceId: string, nodeId: string | null,
  backend: NonNullable<AgentSession['agentId']>, id: string, at: number): WorkbenchState {
  const source = issueSource(issue);
  const workspace = state.spaces.find(space => space.id === workspaceId);
  if (!workspace) throw Error('目标工作区已移除。');
  if (state.sessions.some(session => session.id === id)) return state;
  const linked = nodeId === null ? state : linkIssueNode(state, issue, workspaceId, nodeId, id);
  const created = createSession(linked, workspaceId, nodeId, id, at, backend, source.title, {open: false});
  return {...created, sessions: created.sessions.map(session => session.id === id ? {
    ...session, integrationId: backend, cwd: workspace.cwd, issueUrl: source.url,
    draft: `${source.title}\n${source.url}\n\n请查看这条 Issue，整理问题和待确认的信息。`,
  } : session)};
}
