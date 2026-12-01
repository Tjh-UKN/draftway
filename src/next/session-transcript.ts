import type {Message, Run, RunActivity} from './core';

interface ActivityFrame {runId: string; items: RunActivity[]}
export interface TranscriptFrame {id:string;baseRevision:number;revision:number;messages:Message[];activity?:ActivityFrame}
export interface TranscriptSnapshot {revision:number;messages:Message[];activity?:ActivityFrame}

export interface TranscriptActivity {
  item: RunActivity;
  runId: string;
  live: boolean;
  waiting: boolean;
}

export function transcriptPrompts(messages: readonly Message[]) {
  const byMessage = new Map<string, string>();
  const withReplies = new Set<string>();
  let prompt: string | undefined;
  for (const message of messages) {
    if (message.role === 'user') prompt = message.id;
    if (prompt) {
      byMessage.set(message.id, prompt);
      if (message.role === 'assistant') withReplies.add(prompt);
    }
  }
  return {byMessage, withReplies};
}

export function activityByMessage(runs?: readonly Run[], progress?: ActivityFrame): Map<string, TranscriptActivity[]> {
  const groups = new Map<string, TranscriptActivity[]>();
  for (const run of runs ?? []) {
    const waiting = run.state === 'needs_input';
    const live = run.state === 'running' || waiting;
    const hasTool = run.activity?.some(item => item.kind !== 'thinking' && item.status === 'running');
    const updates = progress?.runId === run.id ? new Map(progress.items.map(item => [item.id, item])) : undefined;
    for (const stored of run.activity ?? []) {
      const item = live && stored.status === 'running' ? updates?.get(stored.id) ?? stored : stored;
      if (item.kind === 'thinking' && (!live || hasTool || item.status !== 'running')) continue;
      const anchor = item.afterMessageId ?? `${run.id}-user`;
      const entry = {item, runId: run.id, live, waiting};
      const group = groups.get(anchor);
      if (group) group.push(entry);
      else groups.set(anchor, [entry]);
    }
  }
  return groups;
}

export function reuseMessages(previous:Message[],next:Message[]):Message[] {
  const byId=new Map(previous.map(message=>[message.id,message]));
  const reused=next.map(message=>{
    const old=byId.get(message.id);
    const filesMatch = old?.files === message.files || (old?.files?.length === message.files?.length &&
      message.files?.every((file, index) => {
        const previous = old?.files?.[index];
        return file.kind === previous?.kind && file.name === previous.name && file.path === previous.path;
      }));
    return old&&old.role===message.role&&old.text===message.text&&old.at===message.at&&filesMatch?old:message;
  });
  return reused.length===previous.length&&reused.every((message,i)=>message===previous[i])?previous:reused;
}

// Stream frames belong to one session; typing and other workspaces never subscribe to them.
export class SessionTranscripts {
  private values=new Map<string,TranscriptSnapshot>();
  private bases=new Map<string,number>();
  private listeners=new Map<string,Set<()=>void>>();
  get(id:string){return this.values.get(id);}
  remove(id: string) {
    this.values.delete(id);
    this.bases.delete(id);
    this.listeners.get(id)?.forEach(listener => listener());
  }
  clear(){this.values.clear();this.bases.clear();this.listeners.forEach(listeners=>listeners.forEach(listener=>listener()));}
  subscribe(id:string,listener:()=>void){
    let listeners=this.listeners.get(id);
    if(!listeners)this.listeners.set(id,listeners=new Set());
    listeners.add(listener);
    return ()=>{listeners.delete(listener);if(!listeners.size)this.listeners.delete(id);};
  }
  private publish(id:string,value:TranscriptSnapshot){this.values.set(id,value);this.listeners.get(id)?.forEach(listener=>listener());}
  replace(id:string,revision:number,messages:Message[]){
    this.bases.set(id,Math.max(this.bases.get(id)||0,revision));
    const old=this.values.get(id);
    if(old&&old.revision>revision)return messages;
    const reused=reuseMessages(old?.messages||[],messages);
    if(!old||revision!==old.revision)this.publish(id,{revision,messages:reused});
    return reused;
  }
  apply(frame:TranscriptFrame):boolean {
    const old=this.values.get(frame.id);
    if(!old||(this.bases.get(frame.id)||0)<frame.baseRevision)return false;
    if(old.revision>=frame.revision)return true;
    const updates=new Map(frame.messages.map(message=>[message.id,message]));
    const combined=old.messages.map(message=>{const update=updates.get(message.id);updates.delete(message.id);return update||message;});
    combined.push(...updates.values());
    this.publish(frame.id,{revision:frame.revision,messages:reuseMessages(old.messages,combined),activity:frame.activity});
    return true;
  }
}
