import {expect,it} from 'vitest';
import {insertCommand,matchingCommands,slashRange} from './composer-commands';

it('recognizes a command only on its own line at a collapsed caret',()=>{
  for(const text of ['abc/plan','/usr/bin','https://abc/','/plan please','x /plan','C:/review','//review']){
    expect(slashRange(text,text.length,text.length)).toBeNull();
  }
  expect(slashRange('/plan',2,2)).toBeNull();
  expect(slashRange('/plan',0,5)).toBeNull();
  expect(slashRange('  /PL',5,5)).toEqual({start:2,end:5,query:'pl'});
  expect(matchingCommands('审查').map(item=>item.id)).toEqual(['review']);
  expect(matchingCommands('other')).toEqual([]);
});

it('preserves surrounding text and places the caret in the inserted code block',()=>{
  const text='业务说明\n/code\n后续要求';
  const range=slashRange(text,10,10)!;
  const inserted=insertCommand(text,range,matchingCommands(range.query)[0]);
  expect(inserted).toEqual({text:'业务说明\n```\n\n```\n后续要求',caret:9});
});

it('inserts a template without replacing existing text or sending',()=>{
  const plan=matchingCommands('pl')[0];
  const inserted=insertCommand('a🙂b',{start:3,end:3,query:''},plan);
  expect(inserted.text).toEqual('a🙂\n'+plan.text+'\nb');
  expect(inserted.text.slice(inserted.caret)).toEqual('\nb');
});
