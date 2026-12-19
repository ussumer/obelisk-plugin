import { contentText } from './contract.js';

export type ToolEvent = ReturnType<typeof call> | ReturnType<typeof result>;
function toolInput(value: unknown): unknown {
  if (typeof value !== 'string') return value ?? null;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

export function call(id: string | undefined, name: string | undefined, value: unknown, path?: (string | number)[]) {
  const input = toolInput(value);
  const filePath =
    input && typeof input === 'object' && 'file_path' in input && typeof input.file_path === 'string' &&
    typeof name === 'string' &&
    ['read', 'edit', 'write', 'notebookedit'].includes(name.toLowerCase())
      ? input.file_path
      : null;
  return { kind: 'tool_call' as const, id, name: name ?? null, input, filePath, path };
}

export function result(id: string | undefined, value: unknown, explicitError?: boolean, path?: (string | number)[]) {
  const content = typeof value === 'string' || Array.isArray(value)
    ? contentText(value)
    : JSON.stringify(value ?? '');
  const exit = /^(?:Exit code\s*:?\s*|Process exited with code\s+)(-?\d+)\b/i.exec(content);
  const failed = explicitError === true || (exit !== null && Number(exit[1]) !== 0);
  return { kind: 'tool_result' as const, id, content, failed, path };
}
