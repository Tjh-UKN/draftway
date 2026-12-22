import type {AgentSession} from '../../next/core';

export interface Check {name:string;status:string;url:string;verified:boolean}
export interface Pull {
  platform:'GitCode'|'GitHub';repo:string;number:number;url:string;title:string;state:string;updated:string;
  head:string;branch:string;base:string;draft:boolean;additions:number|null;deletions:number|null;
  files:number|null;comments:number|null;ci:string;checks:Check[];total:number;progress:string;
  gates:string[];labels:string[];warning:string[];
}
export interface Source {at:number;login:string;error:string;pulls:Pull[]}
export interface Snapshot {
  enabled:boolean;busy:boolean;revision:number;error:string;sources:Record<string,Source>;links:Record<string,string[]>;
}
export function needsAction(p:Pull){
  return p.state==='open'&&(p.progress==='有冲突'||p.gates.some(g=>['需要修改','有未解决讨论','分支缺失','CI 门禁未通过','需更新分支'].includes(g))||
    p.progress==='需更新分支'||p.labels.some(l=>['needs-issue','stat/needs-squash'].includes(l))||
    (['失败','取消'].includes(p.ci)&&p.checks.every(c=>c.verified)));
}
export function progress(p:Pull){
  if(p.state!=='open')return p.state==='merged'?'已合入':p.state==='closed'?'已关闭':p.state;
  if(p.draft)return '草稿';
  if(p.progress==='有冲突')return p.progress;
  if(p.gates.includes('需要修改'))return '需要修改';
  if(p.labels.includes('needs-issue'))return '需关联 Issue';
  if(p.labels.includes('stat/needs-squash'))return '需压缩提交';
  return p.gates.find(g=>g!=='已批准')||p.progress||'待确认';
}
export function ciLabel(p:Pull){
  if(!p.ci||p.ci==='未知')return p.state!=='open'&&p.platform==='GitCode'?'按需查看':'未知';
  return p.checks.some(c=>!c.verified)?'最近'+p.ci+' *':p.ci;
}
export function sessionIndex(sessions:AgentSession[]){
  const index=new Map<string, Map<string,string>>();
  for(const session of sessions)for(const message of session.messages){
    for(const match of message.text.matchAll(/https?:\/\/(?:www\.)?(github|gitcode)\.com\/([\w.-]+(?:\/[\w.-]+)+)\/(?:pull|merge_requests)\/(\d+)(?![\w-])/gi)){
      const key=(match[1]+'/'+match[2]+'/'+match[3]).toLowerCase();
      const linked=index.get(key)??new Map<string,string>();
      linked.set(session.id,message.id);index.set(key,linked);
    }
  }
  return index;
}
export function sessionKey(p:Pull){return (p.platform+'/'+p.repo+'/'+p.number).toLowerCase()}
export function filtered(pulls:Pull[],scope:string,platform:string,repo:string,ci:string,q:string){
  const term=q.trim().toLowerCase();
  return pulls.filter(p=>(scope==='all'||(scope==='action'?needsAction(p):p.state===scope))&&(!platform||platform===p.platform)&&
    (!repo||repo===p.repo)&&(!ci||ci===(p.ci||'未知'))&&
    [p.title,p.repo,'#'+p.number,p.branch,p.base,p.head,progress(p),...p.labels].some(t=>t.toLowerCase().includes(term)))
    .sort((a,b)=>Number(needsAction(b))-Number(needsAction(a))||Date.parse(b.updated)-Date.parse(a.updated));
}
