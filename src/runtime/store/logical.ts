// Multiple Claude rows can report the same model response. Only the final
// visible report in this session contributes to a token sum.
const lastUsage = (field: 'input_tokens' | 'output_tokens') => `m.${field} IS NOT NULL AND (
  m.usage_id IS NULL OR NOT EXISTS (
  SELECT 1 FROM transcript_messages u CROSS JOIN raw_records b ON b.id=u.record_id
  WHERE u.usage_id=m.usage_id AND b.source=r.source AND b.session=r.session
    AND u.${field} IS NOT NULL AND u.hidden=0 AND u.meta=0
    AND (b.segment,b.start)>(r.segment,r.start)))`;

const parentUuid = `CASE WHEN m.parent_id IS NOT NULL AND m.parent_id<>'' THEN (
  SELECT CASE WHEN count(*)=1 THEN min(parent.uuid) END
  FROM transcript_messages parent CROSS JOIN logical_records b ON b.id=parent.record_id
  CROSS JOIN messages_fts body ON body.rowid=b.id
  WHERE parent.native_id=m.parent_id AND b.source=r.source AND b.session=r.session
    AND b.project_path IS r.project_path AND b.id<>r.id) END`;

// Keep session metadata cheap for point lookups. The correlated fields below
// are evaluated only when selected, against the current logical generation.
const titleField = (path: string) =>
  `CASE WHEN json_type(CAST(r.raw AS TEXT),'$.${path}')='text' THEN CAST(r.raw AS TEXT)->>'$.${path}' END`;
const title = `SELECT trim(CASE
    WHEN r.source='claude' AND r.envelope='custom-title' THEN ${titleField('customTitle')}
    WHEN r.source='claude' AND r.envelope='ai-title' THEN ${titleField('aiTitle')}
    WHEN r.source='codex' AND r.kind='thread_name_updated' THEN ${titleField('payload.thread_name')}
    WHEN r.source IN ('penguin','codex') AND r.envelope='session_meta' THEN ${titleField('payload.title')}
    WHEN r.source='dsh' AND r.envelope='session' THEN ${titleField('title')}
  END) AS native_title
  FROM logical_records r
  WHERE r.source=s.source AND r.session=s.id AND r.project_path IS s.project_path
    AND (r.envelope IN ('custom-title','ai-title','session','session_meta') OR r.kind='thread_name_updated')
    AND native_title<>''
  ORDER BY r.envelope='custom-title' DESC,r.ingest_seq DESC LIMIT 1`;

export const logicalViews = `
  CREATE UNIQUE INDEX message_uuids ON transcript_messages(uuid);
  CREATE INDEX message_native_ids ON transcript_messages(native_id) WHERE native_id IS NOT NULL;
  CREATE INDEX message_usage_ids ON transcript_messages(usage_id) WHERE usage_id IS NOT NULL;
  CREATE INDEX message_summaries ON transcript_messages(content_kind) WHERE content_kind='summary';
  CREATE INDEX agent_sessions ON subagent_observations(agent_id);

  CREATE VIEW all_messages AS
    SELECT r.id AS record_id,r.stable_ref,r.source,r.session AS session_id,r.project_path,
      r.timestamp,r.ingest_seq,r.speaker AS role,r.role AS native_role,r.kind AS type,
      CASE WHEN m.content_kind='tool_call' THEN NULL ELSE coalesce(m.text_override,f.body) END AS text,
      p.visibility,p.is_meta,f.body AS search_text,m.cwd,m.native_id,m.parent_id,m.content_kind,
      m.uuid,${parentUuid} AS parent_uuid,
      CASE m.content_kind WHEN 'message' THEN 'text' WHEN 'tool_call' THEN 'tool_use'
        ELSE m.content_kind END AS content_type,
      m.model,CASE WHEN ${lastUsage('input_tokens')} THEN m.input_tokens END AS input_tokens,
      CASE WHEN ${lastUsage('output_tokens')} THEN m.output_tokens END AS output_tokens,
      m.sidechain AS is_sidechain,
      (SELECT a.agent_id FROM subagents a WHERE a.source=r.source AND a.agent_id=r.session
        AND a.project_path IS r.project_path LIMIT 1) AS agent_id
    FROM logical_records r JOIN retrieval_policy p ON p.record_id=r.id
    JOIN transcript_messages m ON m.record_id=r.id
    -- Drive lookups by UUID or raw coordinates before probing FTS by rowid.
    CROSS JOIN messages_fts f ON f.rowid=r.id;
  CREATE VIEW messages AS
    SELECT record_id,stable_ref,source,session_id,project_path,timestamp,ingest_seq,role,native_role,type,text,
      search_text,cwd,native_id,parent_id,content_kind,uuid,parent_uuid,content_type,visibility,is_meta,
      model,input_tokens,output_tokens,is_sidechain,agent_id
    FROM all_messages WHERE visibility='visible' AND is_meta=0;

  CREATE VIEW sessions AS
    SELECT s.*,'-'||replace(trim(replace(s.project_path,char(92),'/'),'/'),'/','-') AS project,
      coalesce((${title}),(
        SELECT substr(trim(m.text),1,120) FROM messages m
        WHERE m.source=s.source AND m.session_id=s.id AND m.role='user'
          AND m.content_kind='message' AND trim(m.text,char(9)||char(10)||char(13)||' ')<>''
        ORDER BY m.timestamp IS NULL,m.timestamp,m.ingest_seq LIMIT 1)) AS title,
      (SELECT count(*) FROM messages m WHERE m.source=s.source AND m.session_id=s.id) AS message_count
    FROM session_index s;

  -- A native recap can exist without an FTS entry (Claude away_summary).
  CREATE VIEW summaries AS
    SELECT m.uuid AS id,r.session AS session_id,r.timestamp,r.source,
      coalesce(m.text_override,f.body) AS content,p.visibility,m.input_tokens,m.output_tokens,
      r.stable_ref,r.project_path,r.id AS record_id,p.is_meta
    FROM transcript_messages m JOIN logical_records r ON r.id=m.record_id
    JOIN retrieval_policy p ON p.record_id=r.id LEFT JOIN messages_fts f ON f.rowid=r.id
    WHERE m.content_kind='summary';
`;
