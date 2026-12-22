import {nodeMaterialLimit, parseMaterialTarget, validMaterial, type NodeMaterial} from './material-target';
import {boundedText} from './text';
import {validateReferences, type ResultReference} from './reference-model';
export type NodeKind = 'root' | 'idea' | 'analysis' | 'event' | 'document' | 'code' | 'artifact';
export interface NodeUpdate {id: string; text: string; at: number; sessionId?: string}
export interface Decision {
  id: string;
  text: string;
  reason: string;
  at: number;
  evidence?: {
    nodeId: string; title: string; body: string;
    referenceId?: string; workspaceId?: string; workspaceName?: string; excerpt?: boolean;
  };
  fromId?: string;
}
export const decisionTextLimit = 500;
export const decisionReasonLimit = 2000;
export const decisionEvidenceLimit = 1_000_000;
export type ViewKind = 'map' | 'events' | 'notes' | 'web';
export interface MindNode {
  id: string; parentId: string | null; side: -1 | 1; kind: NodeKind;
  title: string; body: string; progress: number; due: string; task?: boolean; status?: 'completed';
  materials?: NodeMaterial[]; updates?: NodeUpdate[]; sourceArtifactId?: string;
  sourceMessage?: {sessionId: string; messageId: string; at: number; excerpt?: string};
  decisions?: Decision[];
  references?: ResultReference[];
}
export interface Space {
  id: string; name: string; intent: string; symbol: 'star' | 'code' | 'book';
  components: ViewKind[]; nodes: MindNode[]; notes: string; website: string;
}
export interface DesignState {version: 2; activeId: string; spaces: Space[]}
export interface PlacedNode {node: MindNode; x: number; y: number; width: number; height: number}
export const storageKey = 'northstar-design-v2';
export const viewNames: Record<ViewKind, string> = {map: '思维', events: '事件', notes: '随记', web: '网页'};
export const viewDescriptions: Record<ViewKind, string> = {map: '让想法围绕一个中心生长', events: '从节点延伸，持续推进每一件事', notes: '留下还没有成形的灵感', web: '接入你已经在使用的工具'};
const node = (id: string, parentId: string | null, title: string, side: -1 | 1 = 1, kind: NodeKind = 'idea', progress = 0, body = ''): MindNode => ({id, parentId, title, side, kind: kind === 'event' ? 'idea' : kind, ...(kind === 'event' ? {task: true} : {}), progress, body, due: ''});

export function seedState(): DesignState {
  const design: Space = {
    id: 'design', name: '产品设计', intent: '让想法与行动，在同一个空间生长。', symbol: 'star', components: ['map', 'events', 'notes'], website: '',
    notes: '好的工具，应该让事情变简单。\n\n先有一个清晰的方向，再让想法自然生长。只有需要时，才展开下一层。',
    nodes: [
      node('northstar', null, '新的 Draftway', 1, 'root', 0, '一个方向，两种生长。想清楚，然后做出来。'),
      node('think', 'northstar', '想清楚', -1, 'idea', 0, '从想法出发，保留思考的自由。'),
      node('simplicity', 'think', '一个中心，逐层展开', -1, 'idea', 0, '首屏只保留一个中心。复杂度随人的意图出现，而不是一开始堆在眼前。'),
      node('composition', 'think', '工具围绕事情组织', -1, 'idea', 0, '工作区属于业务；组件属于工作区。不同的事情，有不同的工具组合。'),
      node('act', 'northstar', '做出来', 1, 'idea', 0, '每个值得付诸行动的想法，都可以成为一件有进展的事。'),
      node('link', 'act', '连接想法与事件', 1, 'event', 75, '点击思维节点就能编辑事件。思维图和事件列表使用同一条记录，进度随时同步。'),
      node('spaces', 'act', '工作区自由组合', 1, 'event', 40, '切换业务的同时，切换思维、事件、随记和网页入口。每个工作区都可以调整组件和顺序。'),
      node('experience', 'act', '打磨界面与动效', 1, 'event', 20, '留白、层级与节奏。让注意力始终停留在正在做的那件事。'),
    ],
  };
  const review: Space = {id: 'review', name: '研发检视', intent: '让每一次检视，都有清晰的去向。', symbol: 'code', components: ['web', 'events', 'map'], website: '', notes: '', nodes: [node('review-root', null, 'PR 检视', 1, 'root'), node('review-idea', 'review-root', '把注意力留给关键变化', -1), node('review-event', 'review-root', '整理本轮检视结论', 1, 'event', 30, '在此记录检视结论和后续任务。')]};
  const learn: Space = {id: 'learn', name: '学习与认知', intent: '把知道的，慢慢变成自己的。', symbol: 'book', components: ['map', 'notes', 'events'], website: '', notes: '今天，有什么改变了我的理解？\n\n', nodes: [node('learn-root', null, '理解与内化', 1, 'root'), node('learn-read', 'learn-root', '输入', -1), node('learn-note', 'learn-read', '用自己的话重新表达', -1), node('learn-action', 'learn-root', '输出', 1), node('learn-event', 'learn-action', '写下一个新的认识', 1, 'event', 0)]};
  return {version: 2, activeId: design.id, spaces: [design, review, learn]};
}

export function nodeProgress(nodes: MindNode[], id: string): number {
  const current = nodes.find(n => n.id === id);
  if (!current) return 0;
  const children = taskChildren(nodes, id);
  return children.length ? Math.round(children.reduce((sum, n) => sum + nodeProgress(nodes, n.id), 0) / children.length) : isTask(current) ? current.progress : 0;
}
export const isTask = (node: MindNode) => node.task === true || node.kind === 'event';
export function taskChildren(nodes: MindNode[], id: string): MindNode[] {
  return nodes.filter(n => n.parentId === id).flatMap(n => isTask(n) ? [n] : taskChildren(nodes, n.id));
}
export function syncTaskProgress(nodes: MindNode[]): MindNode[] {
  return nodes.map(node => {const progress = nodeProgress(nodes, node.id); return isTask(node) && progress !== node.progress ? {...node, progress} : node;});
}
export function contentFields(value: string): Pick<MindNode, 'title' | 'body'> | null {
  const lines = value.replace(/\r\n/g, '\n').trimStart().split('\n');
  if (!lines[0]?.trim()) return null;
  const heading = lines.shift()!.trim(); const title = boundedText(heading, 120);
  const overflow = heading.slice(title.length);
  return {title, body: (overflow ? [overflow, ...lines] : lines).join('\n')};
}

type LegacyNode = MindNode & {steps?: {id: string; title: string; done: boolean}[]; reference?: string; completed?: boolean};
export const nodeMigrationBackupKey = 'northstar-shell-before-node-primitives-v1';
export function hasLegacyNodePrimitives(value: unknown): boolean {
  const spaces = (value as {spaces?: Space[]})?.spaces;
  return Array.isArray(spaces) && spaces.some(space => Array.isArray(space?.nodes) && space.nodes.some(node => node && (node.kind === 'event' || ['steps','reference','completed'].some(key => Object.hasOwn(node, key)))));
}
export function migrateNodePrimitives(nodes: MindNode[]): MindNode[] {
  const used = new Set(nodes.map(node => node.id)); const children: MindNode[] = [];
  const migrated = nodes.map(value => {
    const {steps, reference, completed, ...node} = value as LegacyNode;
    if (node.kind === 'event') {node.kind = 'idea'; node.task = true;}
    if (completed !== undefined) {node.task = true; if (completed) node.progress = 100;}
    const materials: NodeMaterial[] = []; const targets = new Set<string>();
    for (const material of node.materials || []) {const target = parseMaterialTarget(material.target).target;if (!targets.has(target)) {materials.push({...material, target});targets.add(target);}else if (materials.find(m=>m.target===target)!.title !== material.title) node.updates=[...(node.updates||[]),{id:'migration-material-'+material.id,text:`合并同一材料的名称：${material.title}\n${material.target}`,at:0}];}
    if (reference?.trim()) {
      try {
        const parsed = parseMaterialTarget(reference);
        if (!targets.has(parsed.target)) {
          let id = 'legacy-reference'; while (materials.some(m => m.id === id)) id += '-1';
          materials.push({id, title: boundedText(parsed.title || '引用材料', 240), target: parsed.target});
        }
      } catch {node.body += (node.body ? '\n\n' : '') + '引用：' + reference;}
    }
    if (node.materials || materials.length) node.materials = materials;
    for (const [index, step] of (steps || []).entries()) {
      let hash = 2166136261; for (const character of node.id + ':' + step.id + ':' + index) hash = Math.imul(hash ^ character.charCodeAt(0), 16777619);
      let id = 'step-' + (hash >>> 0).toString(16); while (used.has(id)) id += '-1'; used.add(id);
      const fields = contentFields(step.title) || {title: '未命名子任务', body: step.title};
      children.push({id, parentId: node.id, side: node.side, kind: 'idea', task: true, ...fields, progress: step.done ? 100 : 0, due: ''});
    }
    return node;
  });
  if (migrated.length + children.length > 250) throw new Error('迁移旧步骤后将超过 250 个节点，原始数据已保留，请先拆分工作区。');
  const normalized = syncTaskProgress([...migrated, ...children]);
  return normalized.map(node => {
    const old = nodes.find(n => n.id === node.id) as LegacyNode | undefined;
    if (!old) return node;
    const changedProgress = (!!old.steps?.length || isTask(old)) && old.progress !== node.progress;
    const changedCompletion = old.completed !== undefined && old.completed !== (node.progress === 100);
    const conflictingProgress = old.completed === true && old.progress !== 0 && old.progress !== 100;
    if (!changedProgress && !changedCompletion && !conflictingProgress) return node;
    return {...node,updates:[...(node.updates||[]),{id:'migration-task-state',text:`迁移前进度：${old.progress}%${old.completed === undefined ? '' : '；完成标记：'+(old.completed?'已完成':'未完成')}。当前进度：${node.progress}%，以任务进度和子任务为准。`,at:0}]};
  });
}

export function descendants(nodes: MindNode[], id: string): MindNode[] {
  const ids = new Set([id]);
  const result: MindNode[] = [];
  for (let i = 0; i < nodes.length; i++) {
    let added = false;
    for (const n of nodes) if (n.parentId && ids.has(n.parentId) && !ids.has(n.id)) {ids.add(n.id); result.push(n); added = true;}
    if (!added) break;
  }
  return result;
}

export function placeNodes(nodes: MindNode[], collapsed: string[] = [], focusId?: string | null): PlacedNode[] {
  const root = nodes.find(n => n.id === focusId) || nodes.find(n => !n.parentId);
  if (!root) return [];
  const children = (id: string) => collapsed.includes(id) ? [] : nodes.filter(n => n.parentId === id);
  const height = (id: string): number => Math.max(108, children(id).reduce((sum, n) => sum + height(n.id), 0));
  const placed: PlacedNode[] = [{node: root, x: 0, y: 0, width: 196, height: 120}];
  function branch(current: MindNode, depth: number, y: number, side: -1 | 1) {
    placed.push({node: current, x: side * (depth === 1 ? 278 : 554 + (depth - 2) * 276), y, width: isTask(current) ? 226 : 208, height: isTask(current) ? 86 : 68});
    const items = children(current.id);
    let top = y - items.reduce((sum, n) => sum + height(n.id), 0) / 2;
    for (const item of items) {const h = height(item.id); branch(item, depth + 1, top + h / 2, side); top += h;}
  }
  for (const side of [-1, 1] as const) {
    const items = children(root.id).filter(n => (focusId ? root.side : n.side) === side);
    let top = -items.reduce((sum, n) => sum + height(n.id), 0) / 2;
    for (const item of items) {const h = height(item.id); branch(item, 1, top + h / 2, side); top += h;}
  }
  return placed;
}

export function newSpace(name: string, preset: 'blank' | 'project' | 'web'): Space {
  const id = crypto.randomUUID();
  const root = node(crypto.randomUUID(), null, name, 1, 'root');
  return {id, name, symbol: preset === 'web' ? 'code' : 'star', intent: '从一个想法开始。', components: preset === 'web' ? ['web', 'events'] : ['map', 'events', 'notes'], website: '', notes: '', nodes: preset === 'project' ? [root, node(crypto.randomUUID(), root.id, '想清楚', -1), node(crypto.randomUUID(), root.id, '做出来', 1)] : [root]};
}

export function sameEvidence(a: Decision['evidence'], b: Decision['evidence']): boolean {
  return a?.nodeId === b?.nodeId && a?.title === b?.title && a?.body === b?.body &&
    a?.referenceId === b?.referenceId && a?.workspaceId === b?.workspaceId && a?.workspaceName === b?.workspaceName &&
    a?.excerpt === b?.excerpt;
}

// History is ordered by confirmation, even after clock changes. Evidence is a
// snapshot and remains readable when the original node is deleted or renamed.
export function validateDecisions(history: Decision[], ownerId: string) {
  if (!Array.isArray(history)) throw Error('判断记录格式无效。');
  const seen = new Map<string, Decision>();
  const validText = (value: string) => typeof value === 'string' && !!value.trim() && !/\p{Surrogate}/u.test(value);
  for (const item of history) {
    if (!item || !validText(item.id) || seen.has(item.id) || !Number.isSafeInteger(item.at) ||
        item.at < 0 || item.at > 8_640_000_000_000_000) throw Error('判断标识重复或时间无效。');
    if (!validText(item.text) || item.text.length > decisionTextLimit) throw Error(`请填写 1–${decisionTextLimit} 字的判断。`);
    if (!validText(item.reason) || item.reason.length > decisionReasonLimit) throw Error(`请填写 1–${decisionReasonLimit} 字的理由。`);
    const evidence = item.evidence;
    if (evidence !== undefined) {
      if (!evidence || !validText(evidence.nodeId) || !validText(evidence.title) || evidence.title.length > 120 ||
          !validText(evidence.body)) throw Error('判断依据缺少标题或正文。');
      const {referenceId, workspaceId, workspaceName, excerpt} = evidence;
      if (referenceId !== undefined || workspaceId !== undefined || workspaceName !== undefined || excerpt !== undefined) {
        if (!validText(referenceId ?? '') || !validText(workspaceId ?? '') || !validText(workspaceName ?? '') ||
            workspaceId === ownerId || (excerpt !== undefined && typeof excerpt !== 'boolean')) {
          throw Error('判断依据的项目来源不完整。');
        }
      }
      if (new TextEncoder().encode(evidence.body).length > decisionEvidenceLimit) {
        throw Error('依据正文超过 1 MB，请先保留相关选段。');
      }
    }
    if (item.fromId !== undefined) {
      const source = seen.get(item.fromId);
      if (!source || item.text !== source.text || !sameEvidence(source.evidence, evidence)) {
        throw Error('恢复的判断与原版本不一致。');
      }
    }
    seen.set(item.id, item);
  }
}

export function parseState(value: unknown): DesignState {
  const result = structuredClone(value) as DesignState;
  if (result?.version !== 2 || !Array.isArray(result.spaces) || !result.spaces.length || !result.spaces.some(s => s.id === result.activeId)) throw new Error('无法读取这份工作区数据。');
  const ids = new Set<string>();
  for (const space of result.spaces) {
    if (typeof space.id !== 'string' || ids.has(space.id) || typeof space.name !== 'string' || !space.name.trim() || space.name.length > 40 || !['star', 'code', 'book'].includes(space.symbol) || typeof space.intent !== 'string' || typeof space.notes !== 'string' || typeof space.website !== 'string' || !Array.isArray(space.components) || !space.components.length || new Set(space.components).size !== space.components.length || space.components.some(c => !Object.keys(viewNames).includes(c)) || !Array.isArray(space.nodes) || !space.nodes.length || space.nodes.length > 250) throw new Error('工作区配置不完整。');
    ids.add(space.id);
    if (space.nodes.filter(n => n.parentId === null && n.kind === 'root').length !== 1) throw new Error('每个工作区需要一个中心。');
    const nodeIds = new Set(space.nodes.map(n => n.id));
    if (nodeIds.size !== space.nodes.length) throw new Error('节点重复。');
    for (const n of space.nodes) {
      if (typeof n.id !== 'string' || typeof n.title !== 'string' || !n.title.trim() || n.title.length > 120 || !['root', 'idea', 'analysis', 'event', 'document', 'code', 'artifact'].includes(n.kind) || ![-1, 1].includes(n.side) || typeof n.body !== 'string' || typeof n.due !== 'string' || !Number.isFinite(n.progress) || n.progress < 0 || n.progress > 100 || (n.kind === 'root') !== (n.parentId === null) || (n.task !== undefined && typeof n.task !== 'boolean') || (n.sourceArtifactId !== undefined && typeof n.sourceArtifactId !== 'string') || (n.updates !== undefined && (!Array.isArray(n.updates) || n.updates.some(u => !u || typeof u.id !== 'string' || typeof u.text !== 'string' || !Number.isFinite(u.at) || (u.sessionId !== undefined && typeof u.sessionId !== 'string'))))) throw new Error('节点内容不完整。');
      if (n.status !== undefined && n.status !== 'completed') throw new Error('节点状态无效。');
      if (n.decisions !== undefined) validateDecisions(n.decisions, space.id);
      if (n.references !== undefined) validateReferences(n.references, space.id);
      // A retained node outlives its source session, including across desktop restores.
      const source = n.sourceMessage;
      if (source !== undefined && (!source || typeof source.sessionId !== 'string' || !source.sessionId.trim() ||
          typeof source.messageId !== 'string' || !source.messageId.trim() || !Number.isFinite(source.at) ||
          (source.excerpt !== undefined && (typeof source.excerpt !== 'string' || !source.excerpt.trim())))) {
        throw new Error('节点的回复来源无效。');
      }
      const legacy = n as LegacyNode;
      if ((legacy.steps !== undefined && (!Array.isArray(legacy.steps) || legacy.steps.length > 100 || legacy.steps.some(s => !s || typeof s.id !== 'string' || typeof s.title !== 'string' || typeof s.done !== 'boolean'))) || (legacy.reference !== undefined && typeof legacy.reference !== 'string') || (legacy.completed !== undefined && typeof legacy.completed !== 'boolean')) throw new Error('旧节点内容不完整。');
      if (n.materials !== undefined && (!Array.isArray(n.materials) || n.materials.length > nodeMaterialLimit || !n.materials.every(validMaterial) || new Set(n.materials.map(m => m.id)).size !== n.materials.length)) throw new Error('关联材料格式无效。');
      let parent = n.parentId;
      const visited = new Set([n.id]);
      while (parent) {if (visited.has(parent) || !nodeIds.has(parent)) throw new Error('节点关系无效。'); visited.add(parent); parent = space.nodes.find(item => item.id === parent)!.parentId;}
    }
    space.nodes = migrateNodePrimitives(space.nodes);
  }
  return result;
}

export function safeWebUrl(value: string): string {
  const parsed = new URL(value.trim());
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || value.length > 2048) throw new Error('请填写完整的 HTTP 或 HTTPS 网页地址。');
  return parsed.href;
}
