import {useEffect} from 'react';
import type {AgentSession, WorkbenchState} from './core';
import {isChatFiles, type ChatFile} from './session-files';

export interface QueuedMessage {
  id: string;
  text: string;
  files?: ChatFile[];
  model?: string;
  effort?: string;
}

export type ChatSend = (session: AgentSession, request?: QueuedMessage & {queued?: true; continuation?: true}) => boolean | void;

export function isChatQueue(value: unknown): value is QueuedMessage[] {
  if (!Array.isArray(value)) return false;
  const ids = new Set<string>();
  for (const item of value) {
    if (!item || typeof item.id !== 'string' || !item.id || ids.has(item.id) ||
        typeof item.text !== 'string' || (!item.text.trim() && !item.files?.length) || item.text.length > 20000 ||
        (item.files !== undefined && !isChatFiles(item.files)) ||
        [item.model, item.effort].some(option => option !== undefined &&
          (typeof option !== 'string' || !option.trim() || option.length > 256))) return false;
    ids.add(item.id);
  }
  return true;
}

function updateSession(state: WorkbenchState, id: string, update: (session: AgentSession) => AgentSession) {
  const current = state.sessions.find(session => session.id === id);
  if (!current) return state;
  const next = update(current);
  return current === next ? state : {...state, sessions: state.sessions.map(session => session === current ? next : session)};
}

export function enqueueChatMessage(state: WorkbenchState, id: string, message: QueuedMessage) {
  const lastRun = [...state.runs].reverse().find(run => run.sessionId === id)?.state;
  const turnFailed = lastRun === 'failed' || lastRun === 'cancelled' || lastRun === 'interrupted';
  return updateSession(state, id, session => ({...session, draft: '', draftFiles: [],
    queuedMessages: [...(session.queuedMessages ?? []), message],
    queuePaused: session.queuePaused || (!session.queuedMessages?.length && turnFailed ? true : undefined)}));
}

export function pauseChatQueue(state: WorkbenchState, id: string) {
  return updateSession(state, id, session => session.queuePaused ? session : {...session, queuePaused: true});
}

export function resumeChatQueue(state: WorkbenchState, id: string) {
  return updateSession(state, id, session => session.queuePaused && session.queuedMessages?.length
    ? {...session, queuePaused: undefined} : session);
}

export function changeQueuedMessage(state: WorkbenchState, id: string, messageId: string, text?: string, files?: ChatFile[]) {
  return updateSession(state, id, session => {
    const messages = session.queuedMessages;
    if (!messages?.some(item => item.id === messageId)) return session;
    const queuedMessages = text === undefined ? messages.filter(item => item.id !== messageId)
      : messages.map(item => item.id === messageId ? {...item, text, files: files ?? item.files} : item);
    return {...session, queuedMessages, queuePaused: queuedMessages.length ? session.queuePaused : undefined};
  });
}

export function moveQueuedMessage(state: WorkbenchState, id: string, messageId: string, targetId: string, send = false) {
  return updateSession(state, id, session => {
    const messages = session.queuedMessages ?? [];
    const from = messages.findIndex(message => message.id === messageId);
    const to = messages.findIndex(message => message.id === targetId);
    if (from < 0 || to < 0 || (from === to && !send)) return session;
    const queuedMessages = [...messages];
    const [message] = queuedMessages.splice(from, 1);
    queuedMessages.splice(to, 0, message);
    return {...session, queuedMessages, queuePaused: send ? undefined : session.queuePaused};
  });
}

function canSendFromQueue(state: WorkbenchState, session: AgentSession | undefined, headId: string) {
  return !!session?.nativeRevision && !session.worktree?.removed && !session.queuePaused && session.queuedMessages?.[0]?.id === headId && !session.requests?.length &&
    !state.runs.some(run => run.sessionId === session.id && (run.state === 'running' || run.state === 'needs_input'));
}

export function canStartQueuedMessage(state: WorkbenchState, id: string, headId: string) {
  return canSendFromQueue(state, state.sessions.find(session => session.id === id), headId);
}

export function useChatQueue(state: WorkbenchState, enabled: boolean, send: ChatSend, sendSettled?: number) {
  useEffect(() => {
    if (!enabled) return;
    for (const session of state.sessions) {
      const head = session.queuedMessages?.[0];
      if (head && canSendFromQueue(state, session, head.id)) {
        send({...session, selectedModel: head.model, selectedEffort: head.effort}, {...head, queued: true});
      }
    }
  }, [state, enabled, send, sendSettled]);
}
