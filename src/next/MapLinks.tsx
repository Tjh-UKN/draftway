import {useState} from 'react';
import MarkdownView from '../MarkdownView';
import CopyButton from '../CopyButton';
import {Dialog} from './ui';
import {ArrowUpLeft, BookmarkCheck, BookOpen, MessageSquare, X} from 'lucide-react';
import type {AgentSession,Workspace} from './core';
import type {MindNode} from './model';
import './map-links.css';

export function NodeLineage({node,space,sessions,onSource,onNode}:{
  node:MindNode;space:Workspace;sessions:AgentSession[];
  onSource:(id:string,messageId:string)=>void;onNode:(id:string)=>void;
}) {
  const source=node.sourceMessage;
  const origin=source && sessions.find(session=>session.id===source.sessionId);
  const available=source && origin?.messages.some(message=>message.id===source.messageId && message.role==='assistant');
  const parent=space.nodes.find(item=>item.id===node.parentId);
  const [reading,setReading]=useState(false);
  const heading=reading?node.body.match(/^\s*#{1,6}\s+([^\r\n]+)\r?\n/):null;
  const preview=heading && heading[1].trim()===node.title && node.body.slice(heading[0].length).trim()
    ? node.body.slice(heading[0].length) : node.body;
  return <>
    {source && <div className="map-provenance">
      {!!node.body.trim()&&<button type="button" className="text-button map-read" aria-label="阅读产物" title="阅读产物" onClick={()=>setReading(true)}>
        <BookOpen size={14}/>阅读
      </button>}
      {origin && available ? <button type="button" className="text-button" aria-label="回到原消息"
        title={origin.title+' · '+new Date(source.at).toLocaleString()} onClick={()=>onSource(origin.id,source.messageId)}>
        <MessageSquare size={13}/><span>{origin.title}</span>回到原消息<ArrowUpLeft size={13}/>
      </button> : <span>{origin?'原消息已不可用':'来源会话已删除'}，已保留正文</span>}
    </div>}
    {parent?.sourceMessage && <div className="map-provenance">
      <button type="button" className="text-button" title={parent.title} onClick={()=>onNode(parent.id)}>
        <ArrowUpLeft size={13}/>上游产物<span>{parent.title}</span>
      </button>
    </div>}
    {reading&&source&&<Dialog title={node.title} className="map-result-reader" onClose={()=>setReading(false)}>
      <article tabIndex={0} data-dialog-initial-focus>
        {source.excerpt!==undefined||node.body.length>100000
          ? <div className="map-result-text">{node.body}</div>
          : <MarkdownView value={preview} allowRemoteImages={false} codeActions/>}
      </article>
      <footer>
        <span>{source.excerpt!==undefined?'会话选段':'会话回复'} · {new Date(source.at).toLocaleString()}</span>
        <CopyButton text={node.body} label="复制产物正文"/>
      </footer>
    </Dialog>}
  </>;
}

export function KeepNotice({node,parent,error,onOpen,onClose}:{
  node?:MindNode;parent?:MindNode;error:string;onOpen:(id:string)=>void;onClose:()=>void;
}) {
  if(!node&&!error)return null;
  return <div role={node?'status':'alert'} className="map-keep-notice">
    {node?<><BookmarkCheck size={15}/><span title={node.title}>已保留到地图{parent?' · '+parent.title:''}</span>
      <button className="text-button" type="button" onClick={()=>onOpen(node.id)}>查看产物</button></>:<span>{error}</span>}
    <button className="icon-button" type="button" aria-label="关闭保留提示" onClick={onClose}><X size={14}/></button>
  </div>;
}
