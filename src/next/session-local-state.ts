import {forgetReading} from './reading-anchor';

export const draftKey = (id: string) => `northstar-session-draft:${id}`;
export const foldedKey = (id: string) => `draftway-folded-replies:${id}`;

export function clearSessionLocalState(ids: string[]) {
  for (const id of ids) {
    forgetReading(id);
    try {
      localStorage.removeItem(draftKey(id));
      localStorage.removeItem(foldedKey(id));
    } catch { /* Session records are kept separately from these browser values. */ }
  }
}
