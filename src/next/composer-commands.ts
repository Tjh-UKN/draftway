import {ArrowLeftRight, ClipboardCheck, Code2, FileText, ListChecks, LocateFixed, ScanSearch} from 'lucide-react';

// These are editable prompt fragments. They never invoke tools or send messages.
export const composerCommands = [
  {id:'plan', label:'制定计划', icon:ListChecks, text:'先检查现状，列出实现步骤、依赖和每一步的验收标准。暂时不要修改文件。\n\n目标：'},
  {id:'review', label:'审查改动', icon:ScanSearch, text:'审查当前改动，按影响程度列出问题。给出文件位置、触发条件和复现方法，并说明还缺哪些测试。'},
  {id:'debug', label:'定位故障', icon:LocateFixed, text:'请根据以下现象定位原因，区分已验证事实与推测，并给出最小复现和验证步骤。\n\n现象：'},
  {id:'verify', label:'验证结果', icon:ClipboardCheck, text:'对照任务目标验证当前结果。运行相关检查，列出实际通过、失败和未验证的项目，并附上依据。'},
  {id:'summary', label:'总结会话', icon:FileText, text:'总结本次会话的目标、关键决策、已完成工作和待解决问题，附上相关文件或链接。'},
  {id:'handoff', label:'整理交接', icon:ArrowLeftRight, text:'整理一份新会话可以直接接手的说明，涵盖当前状态、约束、改动文件、验证结果和下一步。'},
  {id:'code', label:'插入代码块', icon:Code2, text:'```\n\n```', caret:4},
];

export type ComposerCommand = typeof composerCommands[number];
export interface CommandRange {start:number; end:number; query:string}

export function slashRange(value:string, start:number, end:number):CommandRange|null {
  if(start!==end || (end!==value.length && value[end]!=='\n'))return null;
  // Only occupy an entire line. Paths, URLs, and inline slashes remain plain text.
  const lineStart=value.lastIndexOf('\n',start-1)+1;
  const match=/^[ \t]*\/(\p{Letter}{0,24})$/u.exec(value.slice(lineStart,start));
  return match?{start:start-match[1].length-1,end,query:match[1].toLowerCase()}:null;
}

export function matchingCommands(query:string){
  return composerCommands.filter(item=>item.id.startsWith(query)||item.label.includes(query));
}

export function insertCommand(value:string, {start,end}:CommandRange, command:ComposerCommand) {
  const before=value.slice(0,start);
  const after=value.slice(end);
  const prefix=before && !/\s$/.test(before)?'\n':'';
  const suffix=after && !/^\s/.test(after)?'\n':'';
  return {
    text:before+prefix+command.text+suffix+after,
    caret:start+prefix.length+(command.caret??command.text.length),
  };
}
