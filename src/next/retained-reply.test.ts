import {describe, expect, it} from 'vitest';
import {knowledgeCandidates, knowledgeNote} from '../knowledge';
import {createSession, editNodeBody, initialWorkbench, parseWorkbench, renameMapNode, startDemoRun, type Message} from './core';
import {initialMapEditor, mapEditorReducer} from './map-editor';
import {copyMapBranch, deleteMapBranch, moveMapBranch, pasteMapBranch} from './node-operations';
import {durableWorkbench} from './persistence';
import {retainReply, retainedReply, type RetainReplyRequest} from './retained-reply';
import {deleteSessions} from './session-management';

function fixture(text = '  **前提** 与 [证据](https://example.com/)\n\n    code()\n') {
  const state = createSession(initialWorkbench(), 'design', 'act', 'session', 1);
  const message: Message = {id: 'reply', role: 'assistant', text, at: 3};
  state.sessions[0].messages = [{id: 'question', role: 'user', text: '说明', at: 2}, message];
  state.sessions[0].draft = '继续追问';
  const request: RetainReplyRequest = {
    sessionId: 'session', message: {...message}, title: '证据', nodeId: 'kept', parentId: 'think', at: 4,
  };
  return {state, request};
}

describe('retained replies on the map', () => {
  it('keeps the full Markdown and current conversation while a newer turn runs', () => {
    const {state, request} = fixture();
    const active = startDemoRun(state, request.sessionId, '下一问', 'succeeded', 'another', 5);
    const next = retainReply(active, request);
    expect(next.sessions).toBe(active.sessions);
    expect(next.runs).toBe(active.runs);
    expect(next.artifacts).toEqual([]);
    expect(next.spaces[0].dock).toBe(active.spaces[0].dock);
    expect(next.spaces[0].sessionTabs.activeId).toBe('session');
    expect(next.spaces[0].graph).toBe(active.spaces[0].graph);
    expect(retainedReply(active.spaces[0], 'session', 'reply')).toBeUndefined();
    expect(retainedReply(next.spaces[0], 'session', 'reply')).toMatchObject({
      id: 'kept', parentId: 'think', side: -1, kind: 'artifact', title: '证据', body: request.message.text,
      sourceMessage: {sessionId: 'session', messageId: 'reply', at: 4},
    });
  });

  it('deduplicates by selection after moving and editing without merging distinct excerpts or sessions', () => {
    const {state, request} = fixture();
    const excerpt = '前提 与 证据';
    const selection = {...request, excerpt};
    let next = retainReply(state, selection);
    next = moveMapBranch(next, 'design', 'kept', 'act', 'inside');
    next = editNodeBody(next, 'design', 'kept', '我的改写');
    next = renameMapNode(next, 'design', 'kept', '手工标题');
    expect(retainReply(next, {...selection, nodeId: 'duplicate'})).toBe(next);
    next = retainReply(next, {...request, nodeId: 'whole'});
    next = retainReply(next, {...request, nodeId: 'other', excerpt: '证据'});
    next = createSession(next, 'design', null, 'second', 6);
    next.sessions.find(s => s.id === 'second')!.messages = [request.message];
    next = retainReply(next, {...selection, nodeId: 'elsewhere', sessionId: 'second'});
    const space = parseWorkbench(JSON.parse(JSON.stringify(next))).spaces[0];
    expect(retainedReply(space, 'session', 'reply', excerpt)).toMatchObject({
      id: 'kept', parentId: 'act', title: '手工标题', body: '我的改写', sourceMessage: {excerpt},
    });
    expect(retainedReply(space, 'session', 'reply')?.id).toBe('whole');
    expect(retainedReply(space, 'session', 'reply', '证据')?.id).toBe('other');
    expect(retainedReply(space, 'second', 'reply', excerpt)).toMatchObject({id: 'elsewhere', body: excerpt});
  });

  it('survives native transcript stripping and session deletion as an independent knowledge candidate', () => {
    const {state, request} = fixture();
    state.sessions[0].integrationId = 'codex';
    const durable = durableWorkbench(retainReply(state, request));
    expect(durable.sessions[0].messages).toHaveLength(0);
    const restored = parseWorkbench(JSON.parse(JSON.stringify(deleteSessions(durable, ['session']))));
    expect(restored.sessions).toHaveLength(0);
    expect(retainedReply(restored.spaces[0], 'session', 'reply')?.body).toBe(request.message.text);
    const candidate = knowledgeCandidates(restored).find(item => item.source.id === 'kept')!;
    expect(knowledgeNote(candidate)).toMatchObject({
      title: request.title, body: request.message.text,
      knowledgeSource: {kind: 'node', category: 'artifact', workspaceId: 'design', id: 'kept'},
    });
  });

  it('pastes an independent copy with no reply identity and supports undo and redo', () => {
    const {state, request} = fixture();
    const editor = mapEditorReducer(initialMapEditor(state), {
      type: 'edit', workspaceId: 'design', at: request.at, update: s => retainReply(s, request),
    });
    const undone = mapEditorReducer(editor, {type: 'undo', workspaceId: 'design'});
    expect(retainedReply(undone.state.spaces[0], 'session', 'reply')).toBeUndefined();
    const restored = mapEditorReducer(undone, {type: 'redo', workspaceId: 'design'}).state;
    const clipboard = copyMapBranch(restored.spaces[0], 'kept')!;
    const copies = pasteMapBranch(restored, 'design', 'act', clipboard.nodes, ['copy'], 'workspace');
    const copy = copies.spaces[0].nodes.find(n => n.id === 'copy')!;
    expect(copy.body).toBe(request.message.text);
    expect(copy.sourceMessage).toBeUndefined();
    const onlyCopy = deleteMapBranch(copies, 'design', 'kept');
    expect(retainedReply(onlyCopy.spaces[0], 'session', 'reply')).toBeUndefined();
    expect(retainReply(onlyCopy, request).spaces[0].nodes.at(-1)?.id).toBe('kept');
  });

  it('rejects stale content, another workspace, duplicate IDs, missing locations and non-assistant messages', () => {
    const {state, request} = fixture();
    const invalid: Partial<RetainReplyRequest>[] = [
      {sessionId: 'missing'}, {parentId: 'review-root'}, {parentId: 'deleted'}, {nodeId: 'think'},
      {nodeId: ''}, {title: ' '}, {title: 'x'.repeat(121)}, {title: 'A\nB'}, {at: NaN}, {excerpt: '   '},
      {excerpt: '\ud800'}, {message: state.sessions[0].messages[0]},
      {message: {...state.sessions[0].messages[0], role: 'assistant'}},
      {message: {...request.message, text: '后来才有的内容'}}, {message: {...request.message, at: 100}},
      {message: {...request.message, id: 'live-only'}},
    ];
    for (const patch of invalid) expect(() => retainReply(state, {...request, ...patch})).toThrow(Error);
    expect(() => retainReply({...state, activeId: 'review'}, request)).toThrow(/工作区/);
    expect(retainedReply(state.spaces[0], 'session', 'reply')).toBeUndefined();
    const saved = retainReply(state, request);
    saved.spaces[0].nodes.at(-1)!.sourceMessage!.messageId = '';
    expect(() => parseWorkbench(saved)).toThrow(/来源/);
  });

  it('enforces the node cap while allowing a repeated save at capacity', () => {
    const {state, request} = fixture();
    const nodes = state.spaces[0].nodes;
    while (nodes.length < 249) nodes.push({...nodes[1], id: 'filler-' + nodes.length});
    const full = retainReply(state, request);
    expect(full.spaces[0].nodes).toHaveLength(250);
    expect(retainReply(full, request)).toBe(full);
    expect(() => retainReply(full, {...request, nodeId: 'extra', excerpt: '证据'})).toThrow(/250/);
  });

  it('honors the 1 MB UTF-8 knowledge limit without truncating the original or blocking a shorter selection', () => {
    const exact = '🗺'.repeat(250_000);
    const {state, request} = fixture(exact + '!');
    expect(() => retainReply(state, request)).toThrow(/1 MB/);
    const next = retainReply(state, {...request, excerpt: exact});
    expect(next.spaces[0].nodes.at(-1)?.body).toBe(exact);
    expect(next.sessions[0].messages.at(-1)?.text).toBe(exact + '!');
  });
});
