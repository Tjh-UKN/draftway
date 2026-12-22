import {createSession, updateWorkspace, type AgentSession, type WorkbenchState} from './core';
import type {MindNode} from './model';
import {durableWorkbench} from './persistence';
import {validateReferences, type ResultReference} from './reference-model';
import {boundedText} from './text';

export type {ResultReference} from './reference-model';

function eligible(node: MindNode) {
  return (node.kind === 'artifact' || node.kind === 'document') && !!node.body.trim();
}

export function referenceCandidates(state: WorkbenchState, workspaceId: string) {
  return state.spaces.flatMap(space => space.id === workspaceId ? [] :
    space.nodes.filter(eligible).map(node => ({space, node})));
}

function destination(state: WorkbenchState, workspaceId: string, nodeId: string) {
  const space = state.spaces.find(w => w.id === workspaceId);
  if (!space || state.activeId !== workspaceId) throw Error('工作区已切换，请回到原工作区后再操作。');
  const node = space.nodes.find(item => item.id === nodeId);
  if (!node) throw Error('引用所在的节点已不存在。');
  return {space, node};
}

function checkSize(next: WorkbenchState) {
  if (new TextEncoder().encode(JSON.stringify(durableWorkbench(next))).length > 16_000_000)
    throw Error('工作区数据将超过 16 MB，请只引用较短的选段。');
  return next;
}

type AddReference = {
  id: string; at: number; sourceSpaceId: string; sourceNodeId: string; excerpt?: string;
};
export function addReference(state: WorkbenchState, workspaceId: string, nodeId: string, input: AddReference) {
  const {node} = destination(state, workspaceId, nodeId);
  const source = state.spaces.find(w => w.id === input.sourceSpaceId && w.id !== workspaceId);
  const original = source?.nodes.find(item => item.id === input.sourceNodeId);
  if (!source || !original || !eligible(original)) throw Error('来源已不可用，请重新选择其他工作区的文档或产物。');
  const body = input.excerpt ?? original.body;
  if (!body.trim() || !original.body.includes(body)) throw Error('所选片段与原文不符，请重新选择。');
  if (node.references?.some(ref => ref.workspaceId === source.id && ref.nodeId === original.id && ref.body === body))
    throw Error('已引用相同内容。');
  const ref: ResultReference = {
    id: input.id, at: input.at, workspaceId: source.id, workspaceName: source.name,
    nodeId: original.id, title: original.title, body,
    ...(body !== original.body && {excerpt: true}),
  };
  const references = [...(node.references ?? []), ref];
  validateReferences(references, workspaceId);
  return checkSize(updateWorkspace(state, workspaceId, w => ({
    ...w, nodes: w.nodes.map(n => n.id === nodeId ? {...n, references} : n),
  })));
}

export function removeReference(state: WorkbenchState, workspaceId: string, nodeId: string, id: string) {
  const {node} = destination(state, workspaceId, nodeId);
  const references = node.references?.filter(item => item.id !== id);
  if (!references || references.length === node.references?.length) throw Error('引用已移除。');
  return updateWorkspace(state, workspaceId, w => ({
    ...w, nodes: w.nodes.map(n => n.id === nodeId ? {...n, references: references.length ? references : undefined} : n),
  }));
}

export function referenceDraft(ref: Pick<ResultReference,'workspaceName'|'title'|'body'|'excerpt'>) {
  const line = (value: string) => value.replace(/\s+/g, ' ').trim();
  const header = '引用' + (ref.excerpt ? '选段' : '资料') + ' · ' + line(ref.workspaceName) + ' / ' + line(ref.title);
  const draft = header + '\n\n' + ref.body + '\n\n';
  if (draft.length > 20000) throw Error('含来源的草稿超过 20000 字，请先引用较短的片段。');
  return draft;
}

export function createReferenceDraft(state: WorkbenchState, workspaceId: string, nodeId: string, refId: string,
  backend: NonNullable<AgentSession['agentId']>, native: boolean, id: string, at: number) {
  const {space,node} = destination(state, workspaceId, nodeId);
  const source = node.references?.find(ref => ref.id === refId);
  if (!source) throw Error('引用已移除，请重新选择。');
  if (state.sessions.some(item => item.id === id)) throw Error('会话标识重复。');
  const draft = referenceDraft(source);
  const title = boundedText('引用 · ' + node.title.replace(/\s+/g, ' '), 70);
  const created = createSession(state, workspaceId, nodeId, id, at, backend, title);
  return checkSize({...created, sessions: created.sessions.map(item => item.id === id
    ? {...item, draft, cwd: space.cwd, integrationId: native ? backend : item.integrationId} : item)});
}
