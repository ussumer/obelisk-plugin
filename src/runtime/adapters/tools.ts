export type ToolEvent = ReturnType<typeof call> | ReturnType<typeof result>;
function outputText(value: unknown) {
  if (Array.isArray(value))
    return value
      .map((block) => block?.text ?? '')
      .filter(Boolean)
      .join('\n');
  return typeof value === 'string' ? value : JSON.stringify(value ?? '');
}

function toolInput(value: unknown) {
  if (typeof value !== 'string') return value ?? null;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

export function call(id: string | undefined, name: string | undefined, value: unknown) {
  const input = toolInput(value);
  const filePath =
    typeof input?.file_path === 'string' &&
    typeof name === 'string' &&
    ['read', 'edit', 'write', 'notebookedit'].includes(name.toLowerCase())
      ? (input?.file_path ?? null)
      : null;
  return { kind: 'call' as const, id, name: name ?? null, input, filePath };
}

export function result(id: string | undefined, value: unknown, explicitError?: boolean) {
  const content = outputText(value);
  const exit = /^(?:Exit code\s*:?\s*|Process exited with code\s+)(-?\d+)\b/i.exec(content);
  const failed = explicitError === true || (exit !== null && Number(exit[1]) !== 0);
  return { kind: 'result' as const, id, content, failed };
}
