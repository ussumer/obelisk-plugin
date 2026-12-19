export interface Workflow {
  runId: string;
  name: string | null;
  status: string | null;
  timestamp: string | null;
  agents: Map<string, { label: string | null; state: string | null }>;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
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
      agents.set(item.agentId, { label: text(item.label), state: text(item.state) });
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
