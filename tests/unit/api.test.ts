import { it, expect } from 'vitest';
import api from '../../src/scripts/api.ts';
it('serves only recorded summaries on loopback and validates IDs', async () => {
  expect(api.hostname).toBe('127.0.0.1');
  const health = await api.fetch(new Request('http://localhost/health'));
  expect(await health.json()).toEqual({ service: 'SchemaSentinel', version: 1 });
  expect((await api.fetch(new Request('http://localhost/analysis/untrusted'))).status).toBe(400);
  expect((await api.fetch(new Request('http://localhost/analysis/' + '0'.repeat(64)))).status).toBe(404);
  expect((await api.fetch(new Request('http://localhost/analysis', { method: 'POST' }))).status).toBe(
    404,
  );
});
