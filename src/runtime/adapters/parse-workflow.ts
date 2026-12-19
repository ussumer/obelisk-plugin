import type { WorkflowRecord, WorkflowAgentRecord } from './transcript.js';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

export function parseWorkflow(input: unknown): WorkflowRecord | null {
  if (!isObject(input) || typeof input.runId !== 'string' || !input.runId) return null;

  const agents: WorkflowAgentRecord[] = [];
  if (Array.isArray(input.workflowProgress)) {
    // Preserve native offsets so the relationship view can select the latest observation.
    for (const [step, item] of input.workflowProgress.entries()) {
      if (!isObject(item) || item.type !== 'workflow_agent') continue;
      if (typeof item.agentId !== 'string' || !item.agentId) continue;
      agents.push({
        kind: 'workflow_agent',
        agentId: item.agentId,
        label: text(item.label),
        state: text(item.state),
        step,
      });
    }
  }
  return {
    kind: 'workflow',
    runId: input.runId,
    name: text(input.workflowName),
    status: text(input.status),
    timestamp: text(input.timestamp),
    agents,
  };
}
