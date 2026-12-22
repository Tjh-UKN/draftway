import {updateWorkspace, type Message, type WorkbenchState, type Workspace} from './core';
import type {MindNode} from './model';
import {durableWorkbench} from './persistence';

export interface RetainReplyRequest {
  sessionId: string;
  message: Message;
  excerpt?: string;
  parentId: string;
  title: string;
  nodeId: string;
  at: number;
}

// Match the original selection, never the editable node title, body or current parent.
export function retainedReply(space: Workspace, sessionId: string, messageId: string, excerpt?: string): MindNode | undefined {
  return space.nodes.find(({sourceMessage: source}) =>
    source && source.sessionId === sessionId && source.messageId === messageId && source.excerpt === excerpt);
}

export function retainReply(state: WorkbenchState, request: RetainReplyRequest): WorkbenchState {
  const {sessionId, message, excerpt, parentId, nodeId, at} = request;
  const session = state.sessions.find(item => item.id === sessionId);
  if (!session || !sessionId.trim()) throw Error('来源会话已不存在。');
  const space = state.spaces.find(item => item.id === session.workspaceId);
  if (!space || space.id !== state.activeId) throw Error('工作区已切换，请回到来源会话后再保留。');
  if (message?.role !== 'assistant') throw Error('只能保留助手回复。');
  const original = session.messages.find(item => item.id === message.id);
  if (original?.role !== 'assistant' || !original.id.trim() || original.at !== message.at || original.text !== message.text) {
    throw Error('来源回复已变化或尚未保存，请重新选择。');
  }
  if (retainedReply(space, sessionId, message.id, excerpt)) return state;

  const parent = space.nodes.find(item => item.id === parentId);
  if (!parent) throw Error('目标节点已不存在，请重新选择位置。');
  if (space.nodes.length >= 250) throw Error('当前工作区已达到 250 个节点，未保留回复。');
  if (!nodeId?.trim() || space.nodes.some(item => item.id === nodeId)) throw Error('新节点标识无效或重复。');
  if (!Number.isFinite(at)) throw Error('保留时间无效。');
  const title = request.title?.trim();
  if (!title || title.length > 120 || /[\r\n]/.test(title)) throw Error('请填写 1–120 个字符的单行标题。');

  // Rendered Markdown selections may omit delimiters or contain rendered link text.
  const body = excerpt === undefined ? original.text : excerpt;
  if (!original.text.trim() || typeof body !== 'string' || !body.trim()) throw Error('回复或所选内容为空，无法保留。');
  if (/\p{Surrogate}/u.test(title) || /\p{Surrogate}/u.test(body)) throw Error('内容含不完整字符，请重新选择。');
  const encoder = new TextEncoder();
  if (encoder.encode(body).length > 1_000_000) throw Error('正文超过知识库的 1 MB 上限，请选择较短的片段。');

  const node: MindNode = {
    id: nodeId, parentId, side: parent.side, kind: 'artifact', title, body, progress: 0, due: '',
    sourceMessage: {sessionId, messageId: original.id, at, ...(excerpt === undefined ? {} : {excerpt})},
  };
  const next = updateWorkspace(state, space.id, current => ({...current, nodes: [...current.nodes, node]}));
  // Match workspace_state::validate, excluding native transcripts persisted separately.
  if (encoder.encode(JSON.stringify(durableWorkbench(next))).length > 16_000_000) {
    throw Error('保留后工作区数据将超过 16 MB，请改用文件关联。');
  }
  return next;
}
