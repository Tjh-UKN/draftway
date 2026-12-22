import type {VirtualItem} from '@tanstack/react-virtual';

// Measurements and expanded rows are useful within a running window only.
export type ReadingPosition = {offset:number;sizes:VirtualItem[];expanded:Set<string>};
export const positions = new Map<string,ReadingPosition>();
export type ReadingAnchor = {messageId:string;inset:number;expanded?:true};
export const readingKey = (id:string) => 'draftway-reading-anchor:'+id;

export function loadReading(id:string):ReadingAnchor|undefined {
  try {
    const raw=localStorage.getItem(readingKey(id));
    if(!raw)return;
    const value=JSON.parse(raw);
    if(typeof value?.messageId!=='string'||!value.messageId||!Number.isFinite(value.inset))return;
    return {messageId:value.messageId,inset:value.inset,...(value.expanded===true?{expanded:true}:{})};
  } catch {return;}
}

// A row can include an activity log after its message. Track the row crossing the
// viewport edge so that changing earlier row heights doesn't move the reader.
export function captureReading(view:HTMLElement,expanded:Set<string>):ReadingAnchor|undefined {
  const viewport=view.getBoundingClientRect();
  for(const article of view.querySelectorAll<HTMLElement>('[data-message-id]')) {
    const messageId=article.dataset.messageId;
    const box=article.parentElement?.getBoundingClientRect();
    if(!messageId||!box||box.bottom<=viewport.top||box.top>=viewport.bottom)continue;
    return {messageId,inset:Math.round(viewport.top-box.top),...(expanded.has(messageId)?{expanded:true}:{})};
  }
}

// A deletion clears storage before React has necessarily unmounted the pane.
// Invalidate its pending write, including the final pagehide/unmount flush.
const readers=new Map<string,Set<()=>void>>();
export function watchReading(id:string,discard:()=>void) {
  const callbacks=readers.get(id)??new Set();
  callbacks.add(discard);
  readers.set(id,callbacks);
  return ()=>{
    callbacks.delete(discard);
    if(!callbacks.size)readers.delete(id);
  };
}

export function saveReading(id:string,anchor?:ReadingAnchor) {
  try {
    const key=readingKey(id);
    if(anchor)localStorage.setItem(key,JSON.stringify(anchor));
    else localStorage.removeItem(key);
  } catch { /* Memory-only restoration still works when browser storage is unavailable. */ }
}

export function forgetReading(id:string) {
  readers.get(id)?.forEach(discard=>discard());
  positions.delete(id);
  saveReading(id);
}
