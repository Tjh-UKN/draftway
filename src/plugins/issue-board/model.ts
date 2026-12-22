export type IssueState = 'open' | 'closed';
export type IssuePlatform = 'GitHub' | 'GitCode';
export type IssueRelation = 'author' | 'assignee' | 'mentioned' | 'commenter';

export interface Issue {
  number: string;
  url: string;
  title: string;
  state: IssueState;
  updated: string;
  author: string;
  assignees: string[];
  labels: string[];
  comments: number;
  relations: IssueRelation[];
}

export interface IssueRepository {
  platform: IssuePlatform;
  repo: string;
}

export interface IssueSnapshot extends IssueRepository {
  url: string;
  login: string | null;
  warnings: string[];
  issues: Issue[];
}

export interface AccountIssueSnapshot {
  sources: {
    platform: IssuePlatform;
    login: string | null;
    warnings: string[];
    error: string | null;
    issues: (Issue & {repo: string})[];
  }[];
}

export type DisplayedIssue = Issue & Partial<IssueRepository>;

export const relationLabels: Record<IssueRelation, string> = {
  author: '我创建的',
  assignee: '分配给我',
  mentioned: '提及我',
  commenter: '我评论过',
};

export function filterIssues(issues: readonly DisplayedIssue[], query: string) {
  const term = query.trim().toLowerCase();
  const number = term.match(/^#(\d+)$/)?.[1];
  return issues.filter(issue => {
    if (!term) return true;
    if (number) return issue.number === number;
    return [issue.number, issue.title, issue.author, issue.repo || '', issue.platform || '', ...issue.assignees, ...issue.labels]
      .some(field => field.toLowerCase().includes(term));
  });
}

export function normalizeRepository(input: string): string | null {
  const remote = input.trim().match(/^(?:https?:\/\/|ssh:\/\/(?:git@)?|git@)?(github\.com|gitcode\.com)[/:]([\w.-]+(?:\/[\w.-]+)+)\/?$/i);
  if (!remote) return null;
  const host = remote[1].toLowerCase();
  const path = remote[2].replace(/\.git$/i, '');
  const parts = path.split('/');
  if ((host === 'github.com' && parts.length !== 2) || parts.some(part => !part || part === '.' || part === '..')) return null;
  return host + '/' + path;
}
