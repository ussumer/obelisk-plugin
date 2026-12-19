export interface Workflow {
  runId: string;
  name: string | null;
  status: string | null;
  timestamp: string | null;
  agents: Map<string, ReturnType<typeof agentState>>;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function count(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function agentState(item: Record<string, unknown>) {
  return {
    label: text(item.label), state: text(item.state),
    phase: text(item.phaseTitle), model: text(item.model),
    durationMs: count(item.durationMs), tokens: count(item.tokens), toolCalls: count(item.toolCalls),
  };
}

export function parseWorkflow(input: unknown): Workflow | null {
  if (!isObject(input) || typeof input.runId !== 'string' || !input.runId) return null;

  // The archived snapshot retains the full progress log. The last entry wins,
  // even when a previously populated label or state is absent.
  const agents: Workflow['agents'] = new Map();
  if (Array.isArray(input.workflowProgress)) {
    for (const item of input.workflowProgress) {
      if (!isObject(item) || item.type !== 'workflow_agent') continue;
      if (typeof item.agentId !== 'string' || !item.agentId) continue;
      agents.set(item.agentId, agentState(item));
    }
  }
  return {
    runId: input.runId,
    name: text(input.workflowName),
    status: text(input.status),
    timestamp: text(input.timestamp),
    agents,
  };
}
