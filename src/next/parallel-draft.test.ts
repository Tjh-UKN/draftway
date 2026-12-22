import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {clearParallelDrafts, parallelDraftKey, readParallelDraft, saveParallelDraft, type ParallelDraft} from './parallel-draft';

const draft: ParallelDraft = {
  common: '只读检查\n保留空行\n',
  workers: [{backend:'claude', brief:'复核'}, {backend:'codex', brief:'复现'}, {backend:'pi', brief:''}],
};
const key = parallelDraftKey('a');

describe('并行分工暂存', () => {
  const values = new Map<string, string>();
  beforeEach(() => {
    values.clear();
    vi.stubGlobal('localStorage', {
      get length() {return values.size;},
      key: (i: number) => [...values.keys()][i],
      setItem: vi.fn((k: string, v: string) => values.set(k, v)),
      getItem: (k: string) => values.get(k) ?? null,
      removeItem: (k: string) => values.delete(k),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('restores the exact instructions and worker order without send, Git, or worker IDs', () => {
    const form = {...draft, send:true, mode:'shared', probe:{head:'old'},
      workers:draft.workers.map((worker,i)=>({...worker,id:String(i)}))};
    expect(saveParallelDraft(key, form)).toBe(true);
    expect(readParallelDraft(key)).toEqual({draft, temporary:false});
    saveParallelDraft(key, null);
    expect(readParallelDraft(key).draft).toBeNull();
  });
  it('keeps workspace and node assignments separate including on workspace removal', () => {
    const node = parallelDraftKey('a', 'n');
    const peer = parallelDraftKey('a:1', 'n');
    saveParallelDraft(key, draft);
    saveParallelDraft(node, {...draft,common:'节点'});
    saveParallelDraft(peer, {...draft,common:'另一工作区'});
    expect(readParallelDraft(node).draft?.common).toBe('节点');
    expect(readParallelDraft(key).draft?.common).toBe(draft.common);
    clearParallelDrafts('a');
    expect(values.size).toBe(1);
    expect(readParallelDraft(peer).draft?.common).toBe('另一工作区');
  });
  it('ignores malformed assignments, invalid backends and oversized fields', () => {
    for (const invalid of ['{', '{}', JSON.stringify({...draft, workers:[]}),
      JSON.stringify({...draft,workers:[...draft.workers,{backend:'__proto__', brief:''}]}),
      JSON.stringify({...draft,common:'a'.repeat(20001)})]) {
      values.set(key, invalid);
      expect(readParallelDraft(key).draft).toBeNull();
    }
  });
  it('restores a newer in-memory draft on storage failure and removes it on successful retry', () => {
    saveParallelDraft(key, draft);
    vi.mocked(localStorage.setItem).mockImplementationOnce(() => {throw Error('quota');});
    const latest = {...draft,common:'最新分工'};
    expect(saveParallelDraft(key, latest)).toBe(false);
    expect(readParallelDraft(key)).toEqual({draft:latest,temporary:true});
    expect(saveParallelDraft(key, null)).toBe(true);
    expect(readParallelDraft(key).draft).toBeNull();
  });
});
