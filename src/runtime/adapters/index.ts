import { penguin } from './penguin.js';
import { codex } from './codex.js';
import { claude } from './claude.js';
import { dsh } from './dsh.js';
export const adapters = [penguin, codex, claude, dsh];
export function adapterFor(id: string) {
  const a = adapters.find((x) => x.id === id);
  if (!a) throw new Error('Unknown source: ' + id);
  return a;
}
