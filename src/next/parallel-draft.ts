import {agentNames} from './integrations';

export type ParallelDraft = {
  common: string;
  workers: {backend: keyof typeof agentNames; brief: string}[];
};

const prefix = (workspaceId: string) => 'draftway-parallel:v1:' + JSON.stringify(workspaceId) + ':';
export const parallelDraftKey = (workspaceId: string, nodeId?: string) =>
  prefix(workspaceId) + JSON.stringify(nodeId ?? null);

// A failed local write must not make an older copy win when the dialog reopens.
const temporary = new Map<string, ParallelDraft | null>();

export function readParallelDraft(key: string) {
  if (temporary.has(key)) return {draft: temporary.get(key), temporary: true};
  try {
    const raw = localStorage.getItem(key);
    if (raw) {
      const draft: ParallelDraft = JSON.parse(raw);
      const text = (s: unknown) => typeof s === 'string' && s.length <= 20000;
      if (text(draft.common) && Array.isArray(draft.workers) && draft.workers.length >= 2 &&
          draft.workers.length <= 10 && draft.workers.every(worker => worker && text(worker.brief) &&
            typeof worker.backend === 'string' && Object.hasOwn(agentNames, worker.backend))) {
        return {draft, temporary: false};
      }
    }
  } catch { /* Missing storage or damaged data should not block a new assignment. */ }
  return {draft: null, temporary: false};
}

export function saveParallelDraft(key: string, draft: ParallelDraft | null) {
  // Never restore send consent, repository observations, task IDs or isolation mode.
  const value = draft && {
    common: draft.common,
    workers: draft.workers.map(({backend, brief}) => ({backend, brief})),
  };
  try {
    if (value) localStorage.setItem(key, JSON.stringify(value));
    else localStorage.removeItem(key);
    temporary.delete(key);
    return true;
  } catch {
    temporary.set(key, value);
    return false;
  }
}

export function clearParallelDrafts(workspaceId: string) {
  const start = prefix(workspaceId);
  for (const key of temporary.keys()) if (key.startsWith(start)) temporary.delete(key);
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (key?.startsWith(start)) localStorage.removeItem(key);
    }
  } catch { /* The workspace was already removed. */ }
}
