import type { messageUsage } from './message-usage.js';
import type { ToolEvent } from './tools.js';

export type Speaker = 'user' | 'assistant' | 'tool' | 'system' | 'unknown';
export type ParseContext = { session: string; start: number };

// One native row owns all its observations. The archive supplies the canonical
// session, segment, byte range and stable_ref once, independently of native IDs.
export type RowRecord =
  | { kind: 'message' | 'summary'; text: string }
  | ToolEvent
  | { kind: 'tool_approval'; id: string; decision: unknown; path?: (string | number)[] }
  | { kind: 'tool_link'; id: string; linkKind: string }
  | { kind: 'subagent'; parentId: string | null; agentId: string | null; callId?: string };

export interface ParsedTranscript {
  nativeType?: string;
  usage?: ReturnType<typeof messageUsage>;
  usageId?: string;
  sidechain?: boolean;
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
