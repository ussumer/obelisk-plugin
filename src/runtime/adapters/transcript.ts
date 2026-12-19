import type { ToolEvent } from './tools.js';

export type Speaker = 'user' | 'assistant' | 'tool' | 'system' | 'unknown';
export type ParseContext = { session: string; start: number };

// One native row owns all its observations. The archive supplies the canonical
// session, segment, byte range and stable_ref once, independently of native IDs.
export type TranscriptRecord =
  | { kind: 'session'; id: string }
  | { kind: 'message' | 'summary'; text: string }
  | WorkflowRecord
  | WorkflowAgentRecord
  | ToolEvent
  | { kind: 'tool_approval'; id: string; decision: unknown; path?: (string | number)[] }
  | { kind: 'tool_link'; id: string; linkKind: string }
  | { kind: 'subagent'; parentId: string | null; agentId: string | null; callId?: string };

// Workflow sidecars have their own versioned identity, not a JSONL byte offset.
export type WorkflowAgentRecord = {
  kind: 'workflow_agent';
  agentId: string;
  label: string | null;
  state: string | null;
  step: number;
};

export type WorkflowRecord = {
  kind: 'workflow';
  runId: string;
  name: string | null;
  status: string | null;
  timestamp: string | null;
  agents: WorkflowAgentRecord[];
};

export type RowRecord = Exclude<TranscriptRecord, WorkflowRecord | WorkflowAgentRecord>;

export interface ParsedTranscript {
  nativeType?: string;
  // Native message IDs can also identify a row containing only tool blocks.
  nativeId?: string;
  parentId?: string;
  timestamp?: string;
  nativeRole: string | null;
  speaker: Speaker;
  // A workspace hint is authoritative for sources where cwd describes a command.
  workspace?: string | null;
  cwd: string | null;
  gitBranch: string | null;
  annotation?: { form?: 'event' | 'response'; hidden?: boolean; meta?: boolean; promptText?: string };
  searchText: string;
  records: RowRecord[];
}

export function workspaceHint(parsed: ParsedTranscript) {
  return parsed.workspace === undefined ? parsed.cwd : parsed.workspace;
}
