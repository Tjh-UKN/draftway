import {useEffect, useRef, useState} from 'react';
import {invoke, isTauri} from '@tauri-apps/api/core';
import type {IssueSnapshot, IssueState} from './model';

type StateFilter = IssueState | 'all';

interface RepositoryRead {
  data?: IssueSnapshot;
  error?: string;
  at?: number;
}

interface RepositorySource extends RepositoryRead {
  address: string;
  busy: boolean;
}

const refreshInterval = 5 * 60_000;
const batchSize = 3;

export function useIssueRepositories(repositories: readonly string[], state: StateFilter, enabled: boolean) {
  const request = JSON.stringify([state, repositories]);
  const canLoad = isTauri() && enabled && repositories.length > 0;
  const [result, setResult] = useState<{request: string; state: StateFilter; sources: RepositorySource[]}>();
  const cached = useRef(new Map<string, RepositoryRead>());
  const pending = useRef(new Map<string, Promise<RepositoryRead>>());
  const refresh = useRef(() => {});

  useEffect(() => {
    if (!canLoad) return;
    const [state, addresses] = JSON.parse(request) as [StateFilter, string[]];
    let active = true;
    let loading = false;
    let nextRead = Date.now();
    let timer: number | undefined;

    function read(address: string, key: string) {
      const existing = pending.current.get(key);
      if (existing) return existing;
      const request = invoke<IssueSnapshot>('issue_board_load', {root: '', repo: address, state})
        .then<RepositoryRead, RepositoryRead>(
          data => ({data, at: Date.now()}),
          error => ({...cached.current.get(key), error: String(error)}),
        ).then(source => {
          cached.current.set(key, source);
          pending.current.delete(key);
          return source;
        });
      pending.current.set(key, request);
      return request;
    }

    function schedule() {
      window.clearTimeout(timer);
      if (active && !loading && !document.hidden) {
        timer = window.setTimeout(() => void load(false), Math.max(0, nextRead - Date.now()));
      }
    }

    async function load(force: boolean) {
      if (!active || loading || document.hidden) return;
      window.clearTimeout(timer);
      loading = true;
      const now = Date.now();
      const keys = addresses.map(address => JSON.stringify([state, address.toLowerCase()]));
      const sources = addresses.map((address, index): RepositorySource => {
        const previous = cached.current.get(keys[index]);
        const busy = force || !previous?.at || Boolean(previous.error) || now - previous.at >= refreshInterval;
        return {...previous, address, busy};
      });
      function publish() {
        if (active) setResult({request, state, sources: [...sources]});
      }
      publish();
      const targets = sources.flatMap((source, index) => source.busy ? [index] : []);
      for (let start = 0; active && start < targets.length; start += batchSize) {
        await Promise.all(targets.slice(start, start + batchSize).map(async index => {
          const address = addresses[index];
          const source = await read(address, keys[index]);
          sources[index] = {...source, address, busy: false};
          publish();
        }));
      }
      loading = false;
      nextRead = Date.now() + refreshInterval;
      schedule();
    }

    refresh.current = () => { void load(true); };
    document.addEventListener('visibilitychange', schedule);
    schedule();
    return () => {
      active = false;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', schedule);
      refresh.current = () => {};
    };
  }, [canLoad, request]);

  const sources = result?.request === request ? result.sources : repositories.map((address): RepositorySource => {
    const previous = result?.state === state && result.sources.find(source => source.address === address);
    return {...(previous || {}), address, busy: canLoad};
  });
  return {
    sources,
    busy: canLoad && sources.some(source => source.busy),
    at: Math.max(0, ...sources.map(source => source.at ?? 0)) || undefined,
    refresh: () => refresh.current(),
  };
}
