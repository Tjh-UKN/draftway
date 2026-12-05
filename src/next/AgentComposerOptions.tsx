import {Check, ChevronDown, Search} from 'lucide-react';
import {useId,useLayoutEffect,useRef,useState} from 'react';
import type {AgentModelOptions} from './NativeAgents';
import type {ClaudePermissionMode} from './core';
import './agent-composer-options.css';

export interface AgentComposerOptionsProps {
  provider: string;
  options?: AgentModelOptions;
  error?: string;
  model?: string;
  effort?: string;
  effectiveModel?: string;
  effectiveEffort?: string;
  disabled: boolean;
  onSelect: (model: string | undefined, effort: string | undefined) => void;
  onRetry: () => void;
}

const effortNames: Readonly<Record<string, string>> = {
  off: '关闭', none: '无', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高',
};
const effortName = (effort: string) => Object.hasOwn(effortNames, effort) ? effortNames[effort] : effort;

export function AgentComposerOptions({provider, options, error, model, effort, effectiveModel, effectiveEffort, disabled, onSelect, onRetry}: AgentComposerOptionsProps) {
  const configuredModel = options?.model ?? undefined;
  const selectedModel = model ?? effectiveModel ?? configuredModel;
  const selectedEffort = effort ??
    (selectedModel === effectiveModel ? effectiveEffort : undefined) ??
    (selectedModel === configuredModel ? options?.effort : undefined);
  if (!options) return <div className="agent-composer-options">
    {selectedModel && <span>模型 {selectedModel}</span>}
    {selectedEffort && <span>推理强度 {effortName(selectedEffort)}</span>}
    <span role="status" title={error}>{error ? '未获取可选项' : '正在读取模型选项…'}</span>
    {error && <button type="button" disabled={disabled} onClick={onRetry}>重试</button>}
  </div>;

  const {models} = options;
  const current = models.find(option => option.model === selectedModel);
  const efforts = current?.supportedReasoningEfforts ?? [];

  function selectModel(value: string) {
    const nextModel = models.find(option => option.model === value);
    const supports = (candidate?: string | null) =>
      nextModel?.supportedReasoningEfforts.some(option => option.reasoningEffort === candidate);
    const nextEffort = supports(effort) ? effort :
      supports(nextModel?.defaultReasoningEffort) ? nextModel?.defaultReasoningEffort ?? undefined : undefined;
    onSelect(value, nextEffort);
  }

  return <div className="agent-composer-options">
    <OptionPill label="模型" value={selectedModel} summary={current?.displayName||selectedModel||provider}
      choices={models.map(option=>({value:option.model,label:option.displayName||option.model}))}
      disabled={disabled||!models.length} search={models.length>6} onSelect={selectModel}/>
    {(efforts.length>0||selectedEffort)&&<OptionPill label="推理强度" value={selectedEffort??undefined}
      summary={selectedEffort?effortName(selectedEffort):'推理强度'} disabled={disabled||!efforts.length}
      choices={efforts.map(option=>({value:option.reasoningEffort,label:effortName(option.reasoningEffort),description:option.description}))}
      onSelect={value=>onSelect(selectedModel,value)}/>}
  </div>;
}

const claudePermissionOptions: {value: ClaudePermissionMode; label: string; description: string}[] = [
  {value: 'default', label: '手动授权', description: '需要权限时逐次询问。'},
  {value: 'acceptEdits', label: '自动批准编辑', description: '自动批准工作目录内的常规文件操作，其他操作按需询问。'},
  {value: 'auto', label: '自动审核', description: '由 Claude 审核工具操作，需模型和账号支持。'},
  {value: 'plan', label: '计划模式', description: '先查看工作区并提出计划。'},
];

export function ClaudePermissionPicker({mode = 'default', pending, disabled, onSelect}: {
  mode?: ClaudePermissionMode; pending: boolean; disabled: boolean; onSelect: (mode: ClaudePermissionMode) => void;
}) {
  const summary = claudePermissionOptions.find(option => option.value === mode)?.label ?? '手动授权';
  return <OptionPill label="授权模式" value={mode} summary={pending ? '切换中…' : summary}
    choices={claudePermissionOptions} disabled={disabled || pending} onSelect={onSelect}/>;
}

function OptionPill<T extends string>({label,value,summary,choices,disabled,search,onSelect}:{
  label:string;value?:T;summary:string;choices:{value:T;label:string;description?:string}[];
  disabled:boolean;search?:boolean;onSelect:(value:T)=>void;
}){
  const id=useId();
  const root=useRef<HTMLDivElement>(null);
  const anchor=useRef<HTMLButtonElement>(null);
  const searchField=useRef<HTMLInputElement>(null);
  const [open,setOpen]=useState(false);
  const [query,setQuery]=useState('');
  const needle=query.trim().toLowerCase();
  const visible=choices.filter(option=>`${option.label} ${option.value}`.toLowerCase().includes(needle));
  const shown=open&&!disabled;
  useLayoutEffect(()=>{
    if(!shown)return;
    const node=root.current;
    (searchField.current??node?.querySelector<HTMLButtonElement>('[aria-checked=true]')??
      node?.querySelector<HTMLButtonElement>('[role=menuitemradio]'))?.focus();
    const outside=(event:PointerEvent)=>{if(event.target instanceof Node&&!node?.contains(event.target))setOpen(false);};
    document.addEventListener('pointerdown',outside,true);
    return()=>document.removeEventListener('pointerdown',outside,true);
  },[shown]);
  function select(next:T){
    setOpen(false);
    onSelect(next);
    anchor.current?.focus();
  }
  return <div className="agent-option-pill" ref={root} onBlur={event=>{
    if(!event.currentTarget.contains(event.relatedTarget))setOpen(false);
  }} onKeyDown={event=>{
    if(event.nativeEvent.isComposing||event.keyCode===229)return;
    if(event.key==='Escape'&&shown){event.preventDefault();event.stopPropagation();setOpen(false);anchor.current?.focus();return;}
    const items=[...(root.current?.querySelectorAll<HTMLButtonElement>('[role=menuitemradio]')??[])];
    if(event.key==='Enter'&&event.target===searchField.current&&visible.length){event.preventDefault();select(visible[0].value);return;}
    if(!['ArrowUp','ArrowDown'].includes(event.key))return;
    event.preventDefault();
    if(!shown&&!disabled){setQuery('');setOpen(true);return;}
    const index=items.indexOf(document.activeElement as HTMLButtonElement);
    if(items.length)items[(index<0?(event.key==='ArrowUp'?items.length-1:0):(index+(event.key==='ArrowDown'?1:-1)+items.length)%items.length)]?.focus();
  }}>
    <button ref={anchor} type="button" className="agent-option-trigger" aria-label={`${label}：${summary}`} title={`${label}：${summary}`}
      aria-haspopup="menu" aria-controls={shown?id:undefined} aria-expanded={shown} disabled={disabled}
      onClick={()=>{setQuery('');setOpen(!shown);}}><span>{summary}</span><ChevronDown size={12}/></button>
    {shown&&<div id={id} className="agent-option-menu">
      {search&&<label className="agent-option-search"><Search size={14}/><input ref={searchField} aria-label="搜索模型" placeholder="搜索模型…" value={query} onChange={event=>setQuery(event.target.value)}/></label>}
      <div role="menu" aria-label={label} className="agent-option-items">
        {visible.map(option=><button key={option.value} type="button" role="menuitemradio" aria-checked={option.value===value} onClick={()=>select(option.value)}>
          <span>{option.label}{option.description&&<small>{option.description}</small>}</span>{option.value===value&&<Check size={14}/>}
        </button>)}
        {!visible.length&&<p role="status">没有匹配的模型</p>}
      </div>
    </div>}
  </div>;
}
