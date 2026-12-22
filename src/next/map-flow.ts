import {sessionNodeIds, selectWorkspaceTab, updateWorkspace, type AgentSession, type WorkbenchState, type Workspace} from './core';
import {boundedText} from './text';

export function commonOrigin(space:Workspace, members:readonly {session:AgentSession}[]) {
  const id=members[0]?.session.nodeId;
  if (!id || !space.nodes.some(node=>node.id===id)) return null;
  return members.every(({session})=>session.workspaceId===space.id && session.nodeId===id) ? id : null;
}

export function replyParent(space:Workspace,session:AgentSession) {
  if (session.workspaceId!==space.id) return;
  for (const id of sessionNodeIds(session)) {
    const node=space.nodes.find(item=>item.id===id);
    if (node) return node;
  }
  return space.nodes.find(node=>!node.parentId);
}

export function replyTitle(body:string, fallback:string) {
  const first=body.trimStart().split(/[\r\n]/,1)[0]
    .replace(/^[\s#>*_`~-]+/,'').replace(/\[([^\]]+)\]\([^)]+\)/g,'$1')
    .replace(/(\*\*|__|`)/g,'').replace(/\s+/g,' ').trim();
  return boundedText(first||fallback.replace(/\s+/g,' ').trim()||'会话产物',48);
}

// A direct link should expose the target, leaving unrelated branches and other map tabs alone.
export function revealNode(state:WorkbenchState, workspaceId:string, id:string) {
  const space=state.spaces.find(item=>item.id===workspaceId);
  const nodes=new Map(space?.nodes.map(item=>[item.id,item]));
  const target=nodes.get(id);
  if (!space || !target) return state;
  const ancestors=new Set<string>();
  for(let parent=target.parentId; parent&&!ancestors.has(parent);parent=nodes.get(parent)?.parentId??null)
    ancestors.add(parent);
  return updateWorkspace(selectWorkspaceTab(state,workspaceId),workspaceId,current=>{
    const graph=current.graph;
    const focusId=graph.focusId && (graph.focusId===id || ancestors.has(graph.focusId)) ? graph.focusId : null;
    return {...current,sessionPanelOpen:false,graph:{...graph,selectedId:id,focusId,camera:null,
      collapsed:graph.collapsed.filter(key=>!ancestors.has(key))}};
  });
}
