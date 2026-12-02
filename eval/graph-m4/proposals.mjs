// Deterministic M0 adapter shared with the extraction regression. No retrieval question enters the packet.
const empty = () => ({ claims: [], entities: [], relations: [], dependencies: [] });
export function mock(p) {
  const d = empty(),
    byName = new Map(p.known.filter((r) => r.kind === 'claim').map((r) => [r.anchor, r.id]));
  function claim(u, anchor, topic, authority = 'attributed_report', stance = 'reported') {
    const id = 'c' + (d.claims.length + 1);
    d.claims.push({ id, e: u.e, quote: u.text, anchor, topic, authority, stance });
    byName.set(anchor, id);
    return id;
  }
  const get = (prefix) => p.evidence.find((u) => u.text.startsWith(prefix));
  const keep = get('Keep SQLite as'),
    suggest = get('I suggest'),
    failure = get('Migration failed'),
    replay = get('Local replay');
  if (keep) claim(keep, 'SQLite', 'archive format', 'user_decision', 'adopted');
  if (suggest) claim(suggest, 'JSON journal', 'journal', 'assistant_suggestion', 'proposed');
  if (failure) claim(failure, 'Migration', 'checksum', 'tool_fact', 'observed');
  if (replay) {
    const c = claim(replay, 'Local replay', 'archive format');
    const add = (group, from, to, type, u) => d[group].push({ from, to, type, e: u.e, quote: u.text });
    add('dependencies', c, byName.get('SQLite'), 'depends_on', replay);
    d.entities.push(
      { id: 'n1', e: replay.e, name: 'Local replay' },
      { id: 'n2', e: replay.e, name: 'SQLite' },
    );
    add('relations', 'n1', 'n2', 'depends_on', replay);
    add('dependencies', byName.get('SQLite'), c, 'depends_on', replay); // Wrong direction.
    add('dependencies', c, byName.get('Migration'), 'blocks', failure); // Different failure.
  }
  const changed = get('Replace SQLite with a segmented');
  if (changed) {
    const c = claim(changed, 'segmented journal', 'archive format', 'user_decision', 'adopted');
    d.relations.push({
      from: byName.get('SQLite'),
      to: c,
      type: 'replaces',
      e: changed.e,
      quote: changed.text,
    });
  }
  const verified = get('Independent archive verification');
  if (verified) claim(verified, 'segmented journal', 'verification');
  const other = get('Keep SQLite only');
  if (other) claim(other, 'SQLite', 'external canary', 'user_decision', 'adopted');
  return d;
}
