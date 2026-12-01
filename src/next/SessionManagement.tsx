import {useState} from 'react';
import {Pencil, Search, Trash2, X} from 'lucide-react';
import type {AgentSession, WorkbenchState} from './core';
import {SessionRow} from './Sessions';
import {Dialog, Empty} from './ui';

export function SessionManagement({state, workspaceId, disabled, onOpen, onRename, onDelete}: {state: WorkbenchState; workspaceId: string; disabled: boolean; onOpen: (id: string) => void; onRename: (id: string, title: string) => Promise<void>; onDelete: (session: AgentSession) => void}) {
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState<AgentSession | null>(null);
  const sessions = state.sessions.filter(session => session.workspaceId === workspaceId);
  const needle = query.trim().toLocaleLowerCase();
  const recent = (session: AgentSession) => session.messages.at(-1)?.at ?? session.createdAt;
  const visible = sessions.filter(session => !needle ||
    `${session.title} ${session.agentId || ''} ${session.cwd || ''}`.toLocaleLowerCase().includes(needle) ||
    session.messages.some(message => message.text.toLocaleLowerCase().includes(needle) ||
      message.files?.some(file=>file.name.toLocaleLowerCase().includes(needle)))).sort((a,b)=>recent(b)-recent(a));
  return <>
    <div className="session-history-search"><Search size={15} aria-hidden="true"/>
      <input aria-label="搜索会话" placeholder="搜索会话…" value={query} onChange={event=>setQuery(event.target.value)}/>
      {query&&<button type="button" className="icon-button" aria-label="清空搜索" onClick={()=>setQuery('')}><X size={14}/></button>}
    </div>
    <div className="workspace-session-list">{visible.map(session=><div className="managed-session-row" key={session.id} data-session-id={session.id}>
      <SessionRow state={state} session={session} onOpen={()=>onOpen(session.id)} history/>
      <div className="session-row-actions">
        <button type="button" className="icon-button" disabled={disabled} aria-label={`重命名会话：${session.title}`} title="重命名会话" onClick={()=>setEditing(session)}><Pencil size={14}/></button>
        <button type="button" className="icon-button danger-text" disabled={disabled} aria-label={`删除会话：${session.title}`} title="删除会话" onClick={()=>onDelete(session)}><Trash2 size={14}/></button>
      </div>
    </div>)}
    {!visible.length&&<Empty title={sessions.length?'没有匹配的会话':'还没有会话'}/>}</div>
    {editing&&<RenameSessionDialog session={editing} onClose={()=>setEditing(null)} onSave={onRename}/>}
  </>;
}

export function RenameSessionDialog({session, onClose, onSave}: {session: AgentSession; onClose: () => void; onSave: (id: string, title: string) => Promise<void>}) {
  const [title, setTitle] = useState(session.title);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return <Dialog title="重命名会话" className="session-control-dialog" onClose={() => {if (!busy) onClose();}}>
    <form onSubmit={event=>{
      event.preventDefault();
      if(busy||!title.trim())return;
      setBusy(true);setError('');
      void onSave(session.id,title.trim()).then(onClose).catch(error=>{setError(String(error));setBusy(false);});
    }}>
      <label className="field">会话名称<input required maxLength={100} disabled={busy} value={title} onFocus={event=>event.currentTarget.select()}
        onKeyDown={event=>{if(event.key==='Enter'&&(event.nativeEvent.isComposing||event.keyCode===229))event.preventDefault();}}
        onChange={event=>setTitle(event.target.value)}/></label>
      {error&&<p className="tool-error" role="alert">{error}</p>}
      <footer><button type="button" className="outline-button" disabled={busy} onClick={onClose}>取消</button>
        <button className="primary-button" disabled={busy||!title.trim()}>{busy?'正在保存…':'保存名称'}</button></footer>
    </form>
  </Dialog>;
}

export function DeleteDialog({title, description, onClose, onDelete, session}: {title: string; description: string; onClose: () => void; onDelete: () => Promise<void>; session?: boolean}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return <Dialog title={title} className={session?'session-control-dialog':undefined} onClose={() => {if (!busy) onClose();}}>
    <p className="muted">{description}</p>
    <p className="quiet-note">{session?'删除后无法撤销。':'删除后无法撤销。工作目录文件、原始材料和个人工作台业务记录保留。'}</p>
    {error&&<p className="tool-error" role="alert">{error}</p>}
    <footer><button type="button" data-dialog-initial-focus className="outline-button" disabled={busy} onClick={onClose}>取消</button>
      <button type="button" className="primary-button danger-button" disabled={busy} onClick={()=>{
        setBusy(true);setError('');
        void onDelete().then(onClose).catch(error=>{setError(String(error));setBusy(false);});
      }}>{busy?'正在删除…':'确认删除'}</button></footer>
  </Dialog>;
}
