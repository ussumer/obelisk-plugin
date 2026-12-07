import { resolve, isAbsolute } from 'node:path';
import { hash } from './extractor.js';
import type { DatabaseSync } from 'node:sqlite';
import { resolveRef } from '../archive.js';
import { adapterFor } from '../adapters/index.js';
import { toolEvents } from '../tool-events.js';
import { has } from './binding.js';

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
  const header = history.prepare(
    'SELECT raw FROM records WHERE source=? AND session=? AND segment=? AND start=0',
  );
  const lookup =
    has(history, 'tool_facts') &&
    history.prepare(
      "SELECT r.stable_ref,r.start FROM tool_facts f JOIN records r ON r.id=f.record_id WHERE f.call_id=? AND f.kind='call' AND r.source=? AND r.session=? AND r.segment=? AND r.start<=?",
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
    const raw = JSON.parse(resolveRef(history, c.stable_ref).toString('utf8'));
    const native = header.get(c.source, c.session, c.segment)?.raw;
    const h = native instanceof Uint8Array ? JSON.parse(Buffer.from(native).toString()) : {};
    let session = c.session,
      segment = c.segment,
      first = h;
    const visited = new Set<string>();
    while (true) {
      if (visited.has(session)) return null;
      visited.add(session);
      const file = adapterFor(c.source).parentTranscript?.(segment);
      const sub = first.payload?.source?.subagent;
      const parent =
        first.parentSession ??
        first.parentSessionId ??
        first.payload?.forked_from_id ??
        first.payload?.parent_session_id ??
        sub?.thread_spawn?.parent_thread_id ??
        (session === c.session ? raw.parentSessionId : undefined);
      if (!file && !parent) {
        if (sub || first.isSidechain || (session === c.session && raw.isSidechain)) return null;
        break;
      }
      const matches = graph
        .prepare(
          'SELECT DISTINCT session,segment FROM evidence WHERE source=? AND ' +
            (file ? 'segment=?' : 'session=?') +
            ' LIMIT 2',
        )
        .all(c.source, file ?? parent);
      if (matches.length !== 1) return null;
      session = String(matches[0].session);
      segment = String(matches[0].segment);
      const bytes = header.get(c.source, session, segment)?.raw;
      if (!(bytes instanceof Uint8Array)) return null;
      first = JSON.parse(Buffer.from(bytes).toString());
    }
    const lineage = JSON.stringify([c.source, session]);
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
          String(JSON.parse(c.path).reduce((v: any, k: string | number) => v?.[k], raw))
            .normalize('NFKC')
            .replace(/\s+/g, ' ')
            .trim(),
        ),
        lineage,
        proof: c.stable_ref,
        proof_time: c.event_time,
        description: authority === 'user_decision' ? 'direct adoption' : 'firsthand account',
      };
    if (authority !== 'tool_fact' || stance !== 'observed' || c.speaker !== 'tool' || !lookup) return null;
    const results = toolEvents(c.source, raw).filter(
      (x): x is Extract<typeof x, { kind: 'result' }> & { id: string } =>
        x.kind === 'result' && !!x.id && x.content.includes(c.excerpt),
    );
    if (results.length !== 1) return null;
    const outputStart = history
      .prepare('SELECT start FROM records WHERE stable_ref=?')
      .get(c.stable_ref)?.start;
    if (typeof outputStart !== 'number') return null;
    const calls = lookup
      .all(results[0].id, c.source, c.session, c.segment, outputStart)
      .filter((r) => present.get(r.stable_ref));
    if (calls.length !== 1) return null;
    const ref = String(calls[0].stable_ref);
    const events = toolEvents(c.source, JSON.parse(resolveRef(history, ref).toString())).filter(
      (x) => x.kind === 'call' && x.id === results[0].id,
    );
    if (events.length !== 1 || events[0].kind !== 'call') return null;
    const args = events[0].input as Record<string, unknown> | null;
    const cwd = args?.workdir ?? args?.cwd ?? h.payload?.cwd ?? h.payload?.workspace ?? h.cwd ?? raw.cwd;
    const measured = measurement(args, cwd);
    const canonical = (_: string, value: unknown) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
        : value;
    return {
      ...measured,
      input: hash(JSON.stringify([events[0].name, cwd ?? null, args], canonical)),
      output: hash(results[0].content.normalize('NFKC').replace(/\s+/g, ' ').trim()),
      lineage,
      proof: ref,
      proof_time: present.get(ref)!.event_time as string | null,
      description:
        (results[0].failed ? 'failed' : 'observed') +
        ' native ' +
        measured.channel +
        (measured.target ? ' on ' + measured.target : ''),
    };
  };
}
