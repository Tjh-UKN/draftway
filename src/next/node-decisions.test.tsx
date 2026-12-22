import {renderToStaticMarkup} from 'react-dom/server';
import {expect, it} from 'vitest';
import {initialWorkbench} from './core';
import {NodeDecisions} from './NodeDecisions';
import type {Decision} from './decisions';

const first:Decision={id:'first',at:1,text:'暂缓发布',reason:'复测尚未完成'};
const next:Decision={id:'next',at:2,text:'分批发布',reason:'灰度指标已稳定',
  evidence:{nodeId:'source',body:'原始测试记录',title:'回归报告'}};
function render(decisions?:Decision[],readOnly=false) {
  const space=initialWorkbench().spaces[0];
  const node={...space.nodes[0],decisions};
  return renderToStaticMarkup(<NodeDecisions node={node} space={space} readOnly={readOnly}
    onRecord={()=>{}} onNode={()=>{}}/>);
}

it('keeps an empty node compact until the user chooses to record a judgment',()=>{
  const html=render();
  expect(html).toContain('记录判断');
  expect(html).not.toContain('判断历史');
  expect(html).not.toContain('<form');
  expect(render(undefined,true)).toBe('');
});

it('summarizes only the current version and defers large evidence until history opens',()=>{
  const html=render([first,next]);
  expect(html).toContain(next.text);
  expect(html).toContain('判断历史');
  expect(html).toContain('修订判断');
  expect(html).not.toContain(first.text);
  expect(html).not.toContain(next.evidence!.body);
  const locked=render([first,next],true);
  expect(locked).toContain('判断历史');
  expect(locked).not.toContain('修订判断');
});
