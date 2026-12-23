import { Hono } from 'hono';
import { digest } from '../contracts/migration.ts';
import { FileEvidence } from '../services/evidence.ts';

const app = new Hono();
const store = new FileEvidence();
app.get('/health', (c) => c.json({ service: 'SchemaSentinel', version: 1 }));
app.get('/analysis/:id', async (c) => {
  const id = digest.safeParse(c.req.param('id'));
  if (!id.success) return c.json({ error: 'invalid identifier' }, 400);
  const data = await store.load(id.data);
  if (!data) return c.json({ error: 'missing or corrupt analysis' }, 404);
  const { analysisId, status, freshness, riskLevel, candidateApplyStatus, evidenceIds } = data;
  return c.json({
    analysisId,
    status,
    freshness,
    riskLevel,
    candidateApplyStatus,
    evidenceIds,
    asOf: 'recorded analysis',
  });
});
export default { hostname: '127.0.0.1', port: 3000, fetch: app.fetch };
