import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it} from 'vitest';
import {initialWorkbench} from './core';
import {NodeReferences,referenceSelection} from './NodeReferences';
import type {ResultReference} from './references';

it('maps every selected textarea range to the same source substring including Windows line breaks',()=>{
  const body='甲\r\n乙\r\n\r\n丙\n丁\r戊';
  const lines=body.match(/\r\n|[\s\S]/g)!;
  for(let start=0;start<lines.length;start++) {
    for(let end=start;end<=lines.length;end++) {
      const expected=lines.slice(start,end).join('') || undefined;
      expect(referenceSelection(body,start,end)).toBe(expected);
    }
  }
  expect(referenceSelection('🪴一\n二',2,4)).toBe('一\n');
});

function fixture(){
  const state=initialWorkbench();
  const [target,source]=state.spaces;
  const node=target.nodes[0],origin=source.nodes[1];
  origin.kind='document';
  origin.body='保留的结论';
  const ref:ResultReference={id:'ref',workspaceId:source.id,workspaceName:source.name,
    nodeId:origin.id,title:origin.title,body:origin.body,at:123};
  node.references=[ref];
  const render=(readOnly=false)=>renderToStaticMarkup(<NodeReferences state={state} space={target} node={node}
    readOnly={readOnly} onAdd={()=>{}} onRemove={()=>{}} onSource={()=>{}} onDraft={()=>{}}/>);
  return {node,origin,source,ref,render};
}

it('compares snapshots to the correct workspace and distinguishes excerpts from replaced documents',()=>{
  const {ref,source,origin,render}=fixture();
  expect(render()).not.toContain('来源已更新');
  origin.body+=' · 补充材料';
  expect(render()).toContain('来源已更新');
  ref.excerpt=true;
  expect(render()).not.toContain('来源已更新');
  origin.body='另一条结论';
  expect(render()).toContain('来源已更新');
  source.nodes=source.nodes.filter(item=>item.id!==origin.id);
  expect(render()).toContain('来源已移除');
  expect(render()).toContain('保留的结论');
});

it('allows browsing a saved reference in a read-only workspace without exposing write actions',()=>{
  const {node,ref,render}=fixture();
  expect(render(true)).toContain('查看引用 '+ref.title);
  expect(render(true)).not.toContain('引用其他工作区的产物');
  node.references=[];
  expect(render(true)).toBe('');
  expect(render()).toContain('引用其他工作区的产物');
});
