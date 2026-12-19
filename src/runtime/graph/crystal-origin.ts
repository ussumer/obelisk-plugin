import { resolve, isAbsolute } from 'node:path';
import { hash } from './extractor.js';
import type { DatabaseSync } from 'node:sqlite';
import { provenanceReader } from '../store/evidence-reader.js';
import { select } from '../types.js';

export interface Citation {
  stable_ref: string;
  path: string;
  start: number;
  excerpt: string;
  source: string;
  session: string;
  segment: string;
  speaker: string;
  ref_type: string;
  event_time: string | null;
}

export interface Origin {
  channel: string;
  target: string | null;
  input?: string;
  output: string;
  lineage: string;
  proof: string;
  proof_time: string | null;
  description: string;
}

// Prefer the recorded object selector over process names, call IDs or timings.
function measurement(input: unknown, cwd: unknown) {
  if (!input || typeof input !== 'object') return { channel: 'native call', target: null };
  const args = input as Record<string, unknown>;
  const cmd = args.cmd ?? args.command;
  let path = args.path ?? args.file_path ?? args.file ?? args.filename ?? args.target;
  // Shell text is opaque. Only an unambiguous simple path operand provides a narrower
  // scope than the workspace. Shell expansions, streams and extra words do not.
  if (!path && typeof cmd === 'string' && typeof cwd === 'string' && isAbsolute(cwd)) {
    const argv = cmd.trim().split(/\s+/);
    const operands = argv.slice(1).filter((arg) => !arg.startsWith('-'));
    path =
      argv.every((arg) => /^[\w./:=+-]+$/.test(arg)) &&
      operands.length === 1 &&
      (operands[0].includes('/') ||
        operands[0].includes('.') ||
        argv.includes('-p') ||
        argv.includes('--project'))
        ? operands[0]
        : undefined;
  }
  if (typeof path === 'string' && path && typeof cwd === 'string' && isAbsolute(cwd))
    return { channel: 'artifact', target: resolve(cwd, path) };
  const resource = args.url ?? args.uri;
  if (typeof resource === 'string' && resource) return { channel: 'resource', target: resource };
  const selector = args.object_id ?? args.resource_id ?? args.sample_id;
  if (typeof selector === 'string' && selector) return { channel: 'object', target: selector };
  return { channel: 'native call', target: null };
}

export function originReader(history: DatabaseSync, graph: DatabaseSync) {
  const present = graph.prepare('SELECT event_time FROM evidence WHERE stable_ref=?');
  const parents = (by: 'segment' | 'session') => select<{ session: string; segment: string }>(
    graph, `SELECT DISTINCT session,segment FROM evidence WHERE source=? AND ${by}=? LIMIT 2`,
  );
  const bySegment = parents('segment'), bySession = parents('session');
  const native = provenanceReader(
    history,
    (source, by, id) => {
      const matches = (by === 'segment' ? bySegment : bySession).all(source, id);
      return matches.length === 1 ? matches[0] : undefined;
    },
    (ref) => !!present.get(ref),
  );
  return (c: Citation, authority: string, stance: string): Origin | null => {
    if (
      c.ref_type !== 'record' ||
      !(
        (authority === 'tool_fact' && stance === 'observed') ||
        (authority === 'user_decision' && stance === 'adopted') ||
        (authority === 'firsthand_account' && stance === 'observed')
      )
    )
      return null;
    const origin = native.inspect(c);
    if (!origin) return null;
    const lineage = JSON.stringify([c.source, origin.root]);
    if (
      (authority === 'user_decision' && stance === 'adopted' && c.speaker === 'user') ||
      (authority === 'firsthand_account' &&
        stance === 'observed' &&
        ['user', 'assistant'].includes(c.speaker))
    )
      return {
        channel: 'conversation',
        target: lineage,
        output: hash(
          String(origin.field)
            .normalize('NFKC')
            .replace(/\s+/g, ' ')
            .trim(),
        ),
        lineage,
        proof: c.stable_ref,
        proof_time: c.event_time,
        description: authority === 'user_decision' ? 'direct adoption' : 'firsthand account',
      };
    if (authority !== 'tool_fact' || stance !== 'observed' || c.speaker !== 'tool') return null;
    const proof = native.toolProof(c, origin.raw);
    if (!proof) return null;
    const { ref, call, result } = proof;
    const args = call.input as Record<string, unknown> | null;
    const cwd = args?.workdir ?? args?.cwd ?? origin.cwd;
    const measured = measurement(args, cwd);
    const canonical = (_: string, value: unknown) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
        : value;
    return {
      ...measured,
      input: hash(JSON.stringify([call.name, cwd ?? null, args], canonical)),
      output: hash(result.content.normalize('NFKC').replace(/\s+/g, ' ').trim()),
      lineage,
      proof: ref,
      proof_time: present.get(ref)!.event_time as string | null,
      description:
        (result.failed ? 'failed' : 'observed') +
        ' native ' +
        measured.channel +
        (measured.target ? ' on ' + measured.target : ''),
    };
  };
}
