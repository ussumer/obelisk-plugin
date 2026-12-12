import { relative, isAbsolute, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { binding, fileDigest, has, historyPrefix } from './binding.js';
import { validatorVersion } from './extraction.js';
import { currentSourceRules } from './crystals.js';
import type { Phase } from './freeze.js';

export interface QueryGraph {
  file?: string;
  workspace?: string;
  phase?: Phase;
  reason?: string;
}
export function checkRaw(db: DatabaseSync, path: string, options: QueryGraph) {
  const phase = options.phase;
  if (!phase) {
    if (
      options.workspace &&
      (!has(db, 'archive_space') ||
        db.prepare('SELECT workspace FROM archive_space WHERE singleton=1').get()?.workspace !==
          options.workspace)
    )
      throw Error('Raw archive does not match the selected workspace');
    return;
  }
  if (
    fileDigest(path) !== phase.history_sha256 ||
    db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'delete'
  )
    throw Error('Frozen history digest or journal mismatch');
  const raw = binding(db, path, phase.workspace, undefined, phase);
  if (raw.head !== phase.H || historyPrefix(db, raw.head, phase.prefix).digest !== phase.prefix)
    throw Error('Frozen history prefix or cutoff mismatch');
  // Raw SQL and resolve expose the whole authorized database. A graph filter
  // cannot turn a physically shared raw archive into an isolated phase.
  const outside = db
    .prepare('SELECT DISTINCT project_path FROM records')
    .all()
    .some((r) => {
      if (typeof r.project_path !== 'string' || !isAbsolute(r.project_path)) return true;
      const path = relative(phase.workspace, r.project_path);
      return isAbsolute(path) || path === '..' || path.startsWith('..' + sep);
    });
  if (!raw.bound || outside) throw Error('Frozen Skill queries require a workspace-isolated history archive');
}
export function graphBinding(history: DatabaseSync, db: DatabaseSync, path: string, options: QueryGraph) {
  const phase = options.phase;
  if (
    phase &&
    (db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'delete' ||
      fileDigest(options.file!) !== phase.graph_sha256)
  )
    throw Error('snapshot_graph_invalid');
  if (!has(history, 'archive_space')) throw Error('unbound_history');
  const raw = binding(history, path, phase?.workspace ?? options.workspace, undefined, phase);
  if (!raw.bound) throw Error('unbound_history');
  if (!has(db, 'graph_state')) throw Error('schema_incompatible');
  const s = db.prepare('SELECT * FROM graph_state').get();
  if (s?.schema_version !== 2 || s.build_id !== 'stage1-logical-evidence-v1')
    throw Error('schema_incompatible');
  if (s.workspace !== raw.workspace || s.archive_generation !== raw.generation)
    throw Error('graph_binding_mismatch');
  const H = Number(s.processed_seq);
  if (
    !Number.isSafeInteger(H) ||
    H < 0 ||
    H > raw.head ||
    historyPrefix(history, H, s.processed_prefix).digest !== s.processed_prefix
  )
    throw Error('prefix_mismatch');
  const tables: Record<string, string> = {
    claim_version: 'id,topic,subject,statement,authority,stance,condition,event_time',
    support: 'owner,stable_ref,path,start,excerpt',
    graph_relation: 'id,family,type,from_id,to_id,reason',
    evolution: 'id,type,from_id,to_id',
    mention: 'entity,stable_ref,path,start,literal',
    entity: 'id,name',
    evidence: 'stable_ref,ref_type,speaker,source,session,event_time',
    scan_coverage: 'source,root,status,diagnostic',
    extraction_state: 'H,prefix,recipe,validator,gaps',
  };
  if (has(db, 'crystal_basis'))
    Object.assign(tables, {
      crystal_basis: 'cluster,current_id,topic,subject',
      crystal_version: 'id,cluster,conclusion,event_time,status,relations_json',
      crystal_member: 'version,claim_id,contribution',
      crystal_review: 'seq',
      crystal_watermark: 'H,recipe,identity',
    });
  try {
    for (const [table, columns] of Object.entries(tables))
      db.prepare('SELECT ' + columns + ' FROM ' + table + ' LIMIT 0');
  } catch {
    throw Error('schema_incompatible');
  }
  const x = db.prepare('SELECT * FROM extraction_state').get();
  if (
    !x ||
    (x.validator !== validatorVersion &&
      x.validator !== 11 &&
      !(phase && [5, 6, 7, 8, 9, 10].includes(Number(x.validator))))
  )
    throw Error('extraction_unavailable');
  if (x.validator === validatorVersion && !has(db, 'claim_locator')) throw Error('schema_incompatible');
  if (!phase || Number(x.validator) >= 11) {
    try {
      db.prepare(
        'SELECT id,kind,topic,subject,statement,name,conclusion,event_time FROM graph_fts LIMIT 0',
      ).all();
    } catch {
      throw Error('schema_incompatible');
    }
  }
  if (
    !Number.isSafeInteger(x.H) ||
    Number(x.H) > H ||
    Number(x.H) < 0 ||
    (x.H === H ? s.processed_prefix : historyPrefix(history, Number(x.H), x.prefix).digest) !== x.prefix
  )
    throw Error('extraction_prefix_mismatch');
  const frozen = has(db, 'frozen_phase') && db.prepare('SELECT * FROM frozen_phase').get();
  if (
    phase
      ? !frozen ||
        frozen.phase !== phase.phase ||
        H !== phase.H ||
        x.H !== H ||
        x.recipe !== phase.recipe ||
        frozen.recipe !== phase.recipe ||
        frozen.H !== H ||
        (phase.crystal_identity !== undefined &&
          (!has(db, 'crystal_watermark') ||
            db.prepare('SELECT identity FROM crystal_watermark').get()?.identity !== phase.crystal_identity))
      : !!frozen
  )
    throw Error('phase_mismatch');
  const coverage = db
    .prepare('SELECT source,root,status,diagnostic FROM scan_coverage ORDER BY source')
    .all();
  const lagging =
    H !== raw.head ||
    x.H !== H ||
    JSON.stringify(coverage) !==
      JSON.stringify(raw.coverage.sort((a, b) => a.source.localeCompare(b.source)));
  const crystals =
    has(db, 'crystal_basis') &&
    (phase || (x.validator === validatorVersion && currentSourceRules(db))) &&
    !!db.prepare('SELECT 1 FROM crystal_watermark WHERE H=? AND recipe=?').get(x.H, x.recipe);
  return {
    workspace: raw.workspace,
    generation: raw.generation,
    processed: H,
    extracted: Number(x.H),
    validator: Number(x.validator),
    requiresRevalidation: x.validator !== validatorVersion,
    head: raw.head,
    lagging,
    crystals: !!crystals,
    phase: phase?.phase ?? null,
    phaseDigest: phase?.graph_sha256 ?? null,
    coverage: raw.coverage,
    recipe: String(x.recipe),
    prefix: String(s.processed_prefix),
    review: has(db, 'crystal_review')
      ? Number(db.prepare('SELECT coalesce(max(seq),0) n FROM crystal_review').get()!.n)
      : 0,
  };
}
export type QueryBinding = ReturnType<typeof graphBinding>;
