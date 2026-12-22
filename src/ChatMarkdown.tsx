import {Children,createContext,isValidElement,lazy,memo,Suspense,useContext,useId,useMemo,useRef,useState,type ComponentPropsWithoutRef,type ReactNode} from 'react';
import {ChevronDown,ChevronRight,Table2,WrapText} from 'lucide-react';
import {HighlightedCode} from './HighlightedCode';
import CopyButton from './CopyButton';
import {localPath} from './local-paths';
import './chat-markdown.css';

export const ChatSearch=createContext(false);

function ChatCode({children}:{children?:ReactNode}){
  const code=useRef<HTMLPreElement>(null);
  const id=useId();
  const searching=useContext(ChatSearch);
  const child=Children.toArray(children).find(isValidElement<{className?:string;children?:ReactNode}>);
  const language=child?.props.className?.match(/\blanguage-([^\s]+)/)?.[1];
  const parts=Children.toArray(child?.props.children);
  const source=parts.every(part=>typeof part==='string')?parts.join(''):undefined;
  const lines=useMemo(()=>{
    if(!source)return 0;
    let count=0;
    for(let i=source.indexOf('\n');i!==-1;i=source.indexOf('\n',i+1))count++;
    return count;
  },[source]);
  const [wrap,setWrap]=useState(false);
  // Only auto-fold on mount: never collapse a block while the user watches it stream.
  const [collapsed,setCollapsed]=useState(()=>lines>36);
  const folded=collapsed&&!searching&&lines>10;
  const preview=folded?source?.split('\n',10).join('\n'):source;
  const toggleLabel=folded?'展开全部代码':'折叠代码';
  return <div className="chat-code-block" data-wrap={wrap||searching||undefined}>
    <header>
      {lines>10&&!searching&&<button type="button" aria-label={toggleLabel} title={toggleLabel}
        aria-expanded={!folded} aria-controls={id} onClick={()=>setCollapsed(!collapsed)}>
        {folded?<ChevronRight size={15}/>:<ChevronDown size={15}/>}
      </button>}
      <span className="code-language" title={language}>{language||'代码'}</span>
      <small data-label={lines>1?`${lines} 行`:undefined}/>
      <button type="button" title="自动换行" aria-label="自动换行" aria-pressed={wrap||searching}
        disabled={searching} onClick={()=>setWrap(!wrap)}><WrapText size={14}/></button>
      <CopyButton text={()=>source??code.current?.textContent??''} label="复制代码"/>
    </header>
    <pre ref={code} id={id}>{preview&&language&&!localPath(source||'')
      ?<HighlightedCode source={preview} language={language} className={child?.props.className}/>
      :folded?<code>{preview}</code>:children}</pre>
    {folded&&<button className="code-expand" type="button" aria-controls={id} aria-expanded="false"
      onClick={()=>setCollapsed(false)}><ChevronDown size={13}/>展开剩余 {lines-10} 行</button>}
  </div>;
}

function ChatTable({node:_,children,...props}:{node?:unknown}&ComponentPropsWithoutRef<'table'>){
  const table=useRef<HTMLTableElement>(null);
  const searching=useContext(ChatSearch);
  function copyTable(){
    return Array.from(table.current?.rows??[],row=>
      Array.from(row.cells,cell=>(cell.innerText||cell.textContent||'').replace(/[\n\r\t]+/g,' ').trim()).join('\t')
    ).join('\n');
  }
  return <div className="chat-table" data-searching={searching||undefined}>
    <header><Table2 size={13} aria-hidden="true"/><CopyButton text={copyTable} label="复制表格（制表符分隔）"/></header>
    <div className="markdown-table-wrap" tabIndex={0} role="region" aria-label="表格内容">
      <table {...props} ref={table}>{children}</table>
    </div>
  </div>;
}

const ChatEquation=lazy(()=>import('./ChatEquation').catch(()=>({
  default:memo(({source}:{source:string})=><>{source}</>),
})));
function ChatFormula({children}:{children?:ReactNode}){
  const searching=useContext(ChatSearch);
  if(searching||typeof children!=='string'||typeof window==='undefined')return <span>{children}</span>;
  return <Suspense fallback={children}><ChatEquation source={children}/></Suspense>;
}

export const chatCodeComponents={pre:ChatCode,table:ChatTable,span:ChatFormula};
