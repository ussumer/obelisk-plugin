import type { SQLInputValue } from 'node:sqlite';

export interface QueryScope {
  source?: string;
  sessionId?: string;
  project?: string;
  projectPath?: string;
  branch?: string;
  cwd?: string;
  after?: string;
  before?: string;
  limit?: number;
}

export function limit(value: number | undefined, fallback: number) {
  const n = value ?? fallback;
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError('Expected nonnegative integer limit, got ' + n);
  return n;
}

// Stored instants have millisecond precision in UTC. Keep date-only bounds
// as prefixes, but compare equivalent zoned instants in the same format.
export function timeBound(value: string) {
  return /T.*(?:Z|[+-]\d\d:?\d\d)$/i.test(value) ? new Date(value).toISOString() : value;
}

// Each helper supplies its own SQL column names. Script input is always bound.
export function scope(opts: QueryScope, columns: {
  source: string; sessionId: string; timestamp: string;
  project?: string; projectPath?: string; branch?: string; cwd?: string;
}) {
  const clauses: string[] = [];
  const params: SQLInputValue[] = [];
  function add(column: string | undefined, op: string, value?: string) {
    if (column && value !== undefined) {
      clauses.push(`${column} ${op} ?`);
      params.push(value);
    }
  }
  if (opts.source !== 'all') add(columns.source, '=', opts.source);
  add(columns.sessionId, '=', opts.sessionId);
  if (opts.after) add(columns.timestamp, '>', timeBound(opts.after));
  if (opts.before) add(columns.timestamp, '<', timeBound(opts.before));
  add(columns.project, 'LIKE', opts.project);
  add(columns.projectPath, '=', opts.projectPath);
  add(columns.branch, '=', opts.branch);
  add(columns.cwd, 'LIKE', opts.cwd);
  return { where: clauses.join(' AND ') || '1', params };
}
