import type { NativeRecord } from '../types.js';

function modelName(value: unknown) {
  const name = typeof value === 'string' ? value.trim() : '';
  return name && name !== '<synthetic>' ? name : null;
}

function tokens(...fields: unknown[]) {
  let total: number | null = null;
  for (const value of fields) {
    if (value == null) continue;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return null;
    total = (total ?? 0) + value;
    if (!Number.isSafeInteger(total)) return null;
  }
  return total;
}

export function messageUsage(source: string, row: NativeRecord) {
  if (source === 'claude' && row.type === 'assistant' && row.message) {
    const { role, model, usage } = row.message;
    if ((role == null || role === 'assistant') && model !== '<synthetic>') {
      return {
        model: modelName(model),
        inputTokens: tokens(usage?.input_tokens, usage?.cache_creation_input_tokens, usage?.cache_read_input_tokens),
        outputTokens: tokens(usage?.output_tokens),
      };
    }
  }
  if (source === 'dsh' && row.type === 'assistant/message' && row.data) {
    const { message, usage } = row.data;
    const role = message?.role ?? row.data.role;
    if (role == null || role === 'assistant') {
      return {
        model: modelName(message?.source?.model),
        inputTokens: tokens(usage?.inputTokens, usage?.cacheReadTokens),
        outputTokens: tokens(usage?.outputTokens),
      };
    }
  }
  // Codex token_count and Penguin token_usage are separate events without a message identity.
  return { model: null, inputTokens: null, outputTokens: null };
}
