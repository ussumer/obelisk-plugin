// Strict structured outputs require every property to be present. Empty arrays
// and nullable scalar fields represent absent optional proposals and selectors.
const text = { type: 'string' };
const start = {
  type: ['integer', 'null'],
  description: 'UTF-16 offset for a repeated substring; otherwise null.',
};
const strings = { type: 'array', items: text };
const object = (properties: Record<string, object>) => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const rows = (properties: Record<string, object>) => ({
  type: 'array',
  maxItems: 100,
  items: object(properties),
});
const choices = (...values: string[]) => ({ type: 'string', enum: values });
const citation = { e: text, quote: text, start, support: strings };
const edge = { from: text, to: text, ...citation };
const prerequisites = ['depends_on', 'blocks'];

export const extractionFormat = {
  type: 'json_schema',
  json_schema: {
    name: 'obelisk_graph_extraction',
    strict: true,
    schema: object({
      claims: rows({
        id: text,
        ...citation,
        anchor: text,
        topic: text,
        authority: choices(
          'user_decision',
          'assistant_suggestion',
          'tool_fact',
          'firsthand_account',
          'attributed_report',
        ),
        stance: choices('adopted', 'opposed', 'withdrawn', 'proposed', 'observed', 'reported'),
        condition: { type: ['string', 'null'] },
      }),
      entities: rows({ id: text, e: text, name: text, start }),
      relations: rows({
        ...edge,
        type: choices(
          'supports',
          'contradicts',
          'example_of',
          'same_topic',
          'replaces',
          'enriches',
          'confirms',
          'challenges',
          ...prerequisites,
        ),
      }),
      dependencies: rows({ ...edge, type: choices(...prerequisites) }),
      syntheses: rows({ members: strings, conclusion: text }),
    }),
  },
};
