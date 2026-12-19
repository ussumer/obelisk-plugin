import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

export type Source = string;
export interface Locator {
  source: Source;
  session: string;
  segment: string;
  start: number;
  end: number;
  sha256: string;
}
export interface MessageRef extends Locator {
  type: 'message';
}
export type SessionRef = { type: 'session'; source: Source; session: string; ends: MessageRef[] };
export type ChainRef = {
  type: 'workflow';
  source: Source;
  session: string;
  callIds: string[];
  members: MessageRef[];
};
export type RunRef = {
  type: 'workflow-run';
  source: Source;
  session: string;
  runId: string;
  segment: string;
  sha256: string;
};
export type RecordRef = MessageRef | (Locator & { type?: undefined });
export type Citation = RecordRef | SessionRef | ChainRef | RunRef;
export type Cite = (row: Locator) => MessageRef;

export interface Scope {
  source?: Source;
  sessionId?: string;
  project?: string;
  projectPath?: string;
  branch?: string;
  after?: string;
  before?: string;
  limit?: number;
}
export interface ContentBlock {
  type?: string;
  role?: string;
  text?: string;
  name?: string;
  content?: string | ContentBlock[];
  id?: string;
  input?: unknown;
  tool_use_id?: string;
  toolCallId?: string;
  is_error?: boolean;
  isError?: boolean;
}
export interface NativeRecord {
  uuid?: string;
  parentUuid?: string | null;
  parentSession?: string;
  cwd?: string;
  gitBranch?: string;
  type: string;
  timestamp?: string;
  sessionId?: string;
  version?: number;
  id?: string;
  time?: number;
  createdAt?: number;
  subtype?: string;
  summary?: string;
  content?: string | ContentBlock[];
  isSidechain?: boolean;
  isMeta?: boolean;
  isCompactSummary?: boolean;
  interruptedMessageId?: string;
  message?: {
    id?: string;
    role?: string;
    content?: string | ContentBlock[];
    isMeta?: boolean;
    model?: unknown;
    usage?: Record<string, unknown>;
  };
  payload?: {
    new_thread_id?: string;
    source?: string | { subagent?: { thread_spawn?: { parent_thread_id?: string }; parent_thread_id?: string } };
    decision?: unknown;
    sender?: string;
    cwd?: string;
    workspace?: string;
    git?: { branch?: string };
    type?: string;
    session_id?: string;
    id?: string;
    role?: string;
    text?: string;
    output?: unknown;
    name?: string;
    arguments?: unknown;
    input?: unknown;
    message?: string;
    content?: ContentBlock[];
    tool_call_id?: string;
    call_id?: string;
    status?: string;
    is_error?: boolean;
  };
  data?: {
    role?: string;
    source?: { kind?: string };
    usage?: Record<string, unknown>;
    content?: ContentBlock[];
    name?: string;
    arguments?: unknown;
    callId?: string;
    subCallId?: string;
    isError?: boolean;
    message?: {
      role?: string;
      source?: { callId?: string; model?: unknown };
      content?: ContentBlock[];
      isError?: boolean;
      toolCallId?: string;
    };
  };
}

// node:sqlite knows parameter types but cannot infer columns of a SQL projection.
export function select<Row>(db: DatabaseSync, sql: string) {
  return db.prepare(sql) as unknown as {
    get(...params: SQLInputValue[]): Row | undefined;
    all(...params: SQLInputValue[]): Row[];
    iterate(...params: SQLInputValue[]): IterableIterator<Row>;
  };
}
