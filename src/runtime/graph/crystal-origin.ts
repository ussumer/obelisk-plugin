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
  target: string;
  output: string;
  lineage: string;
  proof: string;
  proof_time: string | null;
  description: string;
}

// A transcript name is never positive proof. Direct measurements by different
// mechanisms can corroborate each other. Reads, arbitrary shell code, package
// scripts and repeated invocations of the same mechanism add no new channel.
function measurement(name: string | null, input: unknown) {
  if (!['exec_command', 'Bash', 'bash'].includes(name ?? '') || !input || typeof input !== 'object') return;
  const x = input as Record<string, unknown>,
    cmd = x.cmd ?? x.command;
  if (typeof cmd !== 'string' || !/^[\w./:= -]+$/.test(cmd)) return;
  // Require a concrete input as well as the mechanism. Two wrapper names or
  // fresh call IDs do not distinguish measurements of the same artifact.
  const match =
    /^(tsc --noEmit (?:--project|-p)|node --test|(?:python -m )?pytest|git diff --check --) ([\w./-]+)$/.exec(
      cmd,
    );
  if (!match || match[2].startsWith('-') || match[2].split('/').includes('..')) return;
  const target = match[2].replace(/^(\.\/)+/, '');
  return {
    channel: match[1].startsWith('tsc')
      ? 'compiler'
      : match[1].startsWith('git')
        ? 'repository check'
        : 'test runner',
    target,
  };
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
        (authority === 'user_decision' && stance === 'adopted')
      )
    )
      return null;
    const raw = JSON.parse(resolveRef(history, c.stable_ref).toString('utf8'));
    const native = header.get(c.source, c.session, c.segment)?.raw;
    const h = native instanceof Uint8Array ? JSON.parse(Buffer.from(native).toString()) : {};
    // Exclude derived sessions even when the child's own surviving lines have
    // distinct text. M1 already excludes Codex mirrors and DSH inherited seeds.
    if (
      adapterFor(c.source).parentTranscript?.(c.segment) ||
      h.parentSession ||
      h.parentSessionId ||
      h.payload?.forked_from_id ||
      h.payload?.source?.subagent ||
      h.payload?.parent_session_id ||
      raw.isSidechain ||
      raw.parentSessionId
    )
      return null;
    const lineage = JSON.stringify([c.source, c.session]);
    if (authority === 'user_decision' && stance === 'adopted' && c.speaker === 'user')
      return {
        channel: 'workspace user decision',
        target: 'workspace user',
        output: hash(c.excerpt),
        lineage,
        proof: c.stable_ref,
        proof_time: c.event_time,
        description: 'direct adoption',
      };
    if (authority !== 'tool_fact' || stance !== 'observed' || c.speaker !== 'tool' || !lookup) return null;
    const results = toolEvents(c.source, raw).filter((x) => x.kind === 'result');
    if (results.length !== 1 || !results[0].id || !results[0].content.includes(c.excerpt)) return null;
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
    const measured = measurement(events[0].name, events[0].input);
    if (!measured) return null;
    const args = events[0].input as Record<string, unknown>;
    const cwd = args.workdir ?? args.cwd ?? h.payload?.cwd ?? h.payload?.workspace ?? h.cwd ?? raw.cwd;
    if (typeof cwd !== 'string' || !isAbsolute(cwd)) return null;
    const target = resolve(cwd, measured.target);
    return {
      ...measured,
      target,
      output: hash(results[0].content.normalize('NFKC').replace(/\s+/g, ' ').trim()),
      lineage,
      proof: ref,
      proof_time: present.get(ref)!.event_time as string | null,
      description:
        (results[0].failed ? 'failed' : 'observed') + ' native ' + measured.channel + ' on ' + target,
    };
  };
}
