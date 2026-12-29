import type {MindNode, PlacedNode} from './model';

export type WorkspaceNodeSize = {width: number; height: number};
export type WorkspaceGraphNode = PlacedNode & {depth: number; branchId: string | null};

type Branch = WorkspaceNodeSize & {
  node: MindNode;
  children: Branch[];
  span: number;
  childrenSpan: number;
  gap: number;
};

export function layoutWorkspaceGraph(
  nodes: MindNode[],
  collapsed: readonly string[],
  focusId: string | null,
  sizeOf: (node: MindNode, depth: number) => WorkspaceNodeSize,
): WorkspaceGraphNode[] {
  const root = nodes.find(node => node.id === focusId) ?? nodes.find(node => node.parentId === null);
  if (!root) return [];

  const folded = new Set(collapsed);
  const childrenByParent = new Map<string, MindNode[]>();
  for (const node of nodes) {
    if (node.parentId === null) continue;
    const siblings = childrenByParent.get(node.parentId);
    if (siblings) siblings.push(node);
    else childrenByParent.set(node.parentId, [node]);
  }

  let trunkEnd = root;
  let trunkChildren = childrenByParent.get(trunkEnd.id);
  while (trunkChildren?.length === 1) {
    trunkEnd = trunkChildren[0];
    trunkChildren = childrenByParent.get(trunkEnd.id);
  }

  function measureBranch(node: MindNode, depth: number): Branch {
    const size = sizeOf(node, depth);
    const visibleChildren = folded.has(node.id) ? [] : childrenByParent.get(node.id) ?? [];
    const children = visibleChildren.map(child => measureBranch(child, depth + 1));
    const gap = depth === 0 ? 26 : 18;
    const childrenSpan = children.reduce((sum, child) => sum + child.span, 0)
      + Math.max(0, children.length - 1) * gap;
    return {...size, node, children, span: Math.max(size.height, childrenSpan), childrenSpan, gap};
  }

  const placed: WorkspaceGraphNode[] = [];
  function placeBranch(branch: Branch, x: number, y: number, depth: number, branchId: string | null) {
    const {node, width, height, children, gap, childrenSpan} = branch;
    placed.push({node, x, y, width, height, depth, branchId});

    const childLeft = x + width / 2 + (depth === 0 ? 54 : 44);
    // Give each sibling's descendants a separate vertical band, regardless of title height.
    let top = y - childrenSpan / 2;
    for (const child of children) {
      const childBranchId = node === trunkEnd ? child.node.id : branchId;
      placeBranch(child, childLeft + child.width / 2, top + child.span / 2, depth + 1, childBranchId);
      top += child.span + gap;
    }
  }

  placeBranch(measureBranch(root, 0), 0, 0, 0, null);
  return placed;
}
