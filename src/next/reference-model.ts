export type ResultReference = {
  id: string;
  workspaceId: string;
  workspaceName: string;
  nodeId: string;
  title: string;
  body: string;
  at: number;
  excerpt?: boolean;
};

const text = (value: unknown): value is string =>
  typeof value === 'string' && !!value.trim() && !/\p{Surrogate}/u.test(value);

export function validateReferences(references: ResultReference[], ownerId: string) {
  if (!Array.isArray(references)) throw Error('引用列表格式无效。');
  const ids = new Set<string>();
  for (const ref of references) {
    if (!ref || !text(ref.id) || ids.has(ref.id) || !Number.isFinite(ref.at)
        || !text(ref.workspaceId) || ref.workspaceId === ownerId || !text(ref.nodeId)
        || !text(ref.workspaceName) || !text(ref.title) || !text(ref.body)
        || (ref.excerpt !== undefined && typeof ref.excerpt !== 'boolean')) {
      throw Error('引用来源或正文无效。');
    }
    if (new TextEncoder().encode(ref.body).length > 1_000_000)
      throw Error('引用内容超过 1 MB，请只选择需要的段落。');
    ids.add(ref.id);
  }
}
