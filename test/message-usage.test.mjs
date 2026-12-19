import assert from 'node:assert/strict';
import test from 'node:test';
import { messageUsage } from '../skills/history-research/scripts/adapters/message-usage.js';

const empty = { model: null, inputTokens: null, outputTokens: null };
const claude = (usage) => ({ type: 'assistant', message: { role: 'assistant', model: 'claude', usage } });

test('Claude includes both cache components once and preserves reported zeroes', () => {
  const row = claude({
    input_tokens: 2, cache_creation_input_tokens: 3, cache_read_input_tokens: 5,
    cache_creation: { ephemeral_5m_input_tokens: 3 }, output_tokens: 0,
  });
  assert.deepEqual(messageUsage('claude', row), { model: 'claude', inputTokens: 10, outputTokens: 0 });
  assert.deepEqual(messageUsage('claude', claude({ cache_read_input_tokens: 4 })), {
    model: 'claude', inputTokens: 4, outputTokens: null,
  });
});

test('DSH reads the step model and adds only cache reads to input', () => {
  const data = {
    message: { role: 'assistant', source: { model: 'deepseek' } },
    usage: { inputTokens: 3, cacheReadTokens: 5, cacheWriteTokens: 2, outputTokens: 7, totalTokens: 15 },
  };
  assert.deepEqual(messageUsage('dsh', { type: 'assistant/message', data }), {
    model: 'deepseek', inputTokens: 8, outputTokens: 7,
  });
  assert.deepEqual(messageUsage('dsh', { type: 'tool/result', data }), empty);
});

test('missing and malformed counts stay unknown without dropping independent fields', () => {
  for (const value of [undefined, -1, 1.5, '2', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(messageUsage('claude', claude({ input_tokens: value, output_tokens: 1 })), {
      model: 'claude', inputTokens: null, outputTokens: 1,
    });
  }
});

test('ignore synthetic replies, non-assistant records and separate usage events', () => {
  const row = claude({ input_tokens: 1 });
  assert.deepEqual(messageUsage('claude', { ...row, type: 'api-request-blob' }), empty);
  row.message.model = '<synthetic>';
  assert.deepEqual(messageUsage('claude', row), empty);
  const info = { total_token_usage: { input_tokens: 9 }, last_token_usage: { input_tokens: 4 } };
  assert.deepEqual(messageUsage('codex', { type: 'event_msg', payload: { type: 'token_count', info } }), empty);
  const payload = { type: 'token_usage', request: { total: 4 }, session: { total: 9 } };
  assert.deepEqual(messageUsage('penguin', { type: 'event_msg', payload }), empty);
});
