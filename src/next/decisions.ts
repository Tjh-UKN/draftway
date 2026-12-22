import {updateWorkspace, type WorkbenchState} from './core';
import {sameEvidence, validateDecisions, type Decision, type MindNode} from './model';
import {durableWorkbench} from './persistence';

export {decisionTextLimit, decisionReasonLimit, decisionEvidenceLimit, type Decision} from './model';

export interface DecisionRequest {
  id: string;
  at: number;
  text: string;
  reason: string;
  evidenceId?: string;
  referenceId?: string;
  fromId?: string;
}

export function isDecisionEvidence(node: MindNode): boolean {
  return (node.kind === 'artifact' || node.kind === 'document') && !!node.body.trim();
}

export function recordDecision(
  state: WorkbenchState, workspaceId: string, nodeId: string, request: DecisionRequest,
): WorkbenchState {
  const space = state.spaces.find(item => item.id === workspaceId);
  if (!space || workspaceId !== state.activeId) throw Error('工作区已切换，请回到原工作区再确认。');
  const node = space.nodes.find(item => item.id === nodeId);
  if (!node) throw Error('要记录判断的节点已不存在。');

  const history = node.decisions ?? [];
  const {id, at, evidenceId, referenceId, fromId} = request;
  const reason = typeof request.reason === 'string' ? request.reason.trim() : '';
  let text = typeof request.text === 'string' ? request.text.trim() : '';
  let evidence: Decision['evidence'];
  if (fromId !== undefined) {
    if (evidenceId !== undefined || referenceId !== undefined) throw Error('恢复旧版时请保留当时的依据。');
    const source = history.find(item => item.id === fromId);
    if (!source) throw Error('要恢复的判断版本已不存在。');
    text = source.text;
    if (source.evidence) evidence = {...source.evidence};
  } else if (referenceId !== undefined) {
    if (evidenceId !== undefined) throw Error('请只选择一份判断依据。');
    // Use only the snapshot the user imported into this node. Reading the
    // live source here could silently include changes or unselected content.
    const reference = node.references?.find(item => item.id === referenceId);
    if (!reference) throw Error('此节点的引用已不存在，请重新选择依据。');
    const {workspaceId, workspaceName, nodeId, title, body, excerpt} = reference;
    evidence = {referenceId, workspaceId, workspaceName, nodeId, title, body, ...(excerpt !== undefined && {excerpt})};
  } else if (evidenceId !== undefined) {
    const source = space.nodes.find(item => item.id === evidenceId);
    if (!source || !isDecisionEvidence(source)) throw Error('请选择当前工作区内有正文的产物或文档。');
    evidence = {nodeId: source.id, title: source.title, body: source.body};
  }

  const current = history.at(-1);
  if (current && text === current.text && reason === current.reason && sameEvidence(current.evidence, evidence)) {
    throw Error('判断与依据均未变化，无需重复确认。');
  }
  const entry: Decision = {id, at, text, reason, ...(evidence && {evidence}), ...(fromId !== undefined && {fromId})};
  const decisions = [...history, entry];
  validateDecisions(decisions, space.id);
  const next = updateWorkspace(state, workspaceId, owner => ({
    ...owner, nodes: owner.nodes.map(item => item.id === nodeId ? {...item, decisions} : item),
  }));
  if (new TextEncoder().encode(JSON.stringify(durableWorkbench(next))).length > 16_000_000) {
    throw Error('保存判断后工作区数据将超过 16 MB，请缩短正文或改用较短的依据。');
  }
  return next;
}
