import { z } from 'zod';
import type { Query } from '../integrations/sandbox.ts';
import { canonical, compare, hash, key, objectRef, type Ref } from '../contracts/migration.ts';
import { entry, snapshot, type Snapshot, type Edge, type Entry } from '../contracts/analysis.ts';

const catalogSQL = `
WITH relations AS (
 SELECT c.*,n.nspname AS ns,
 CASE c.relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'view' WHEN 'S' THEN 'sequence' ELSE 'table' END AS kind
 FROM pg_class c JOIN pg_namespace n ON c.relnamespace=n.oid
 WHERE n.nspname=ANY($1::text[]) AND c.relkind IN ('r','p','v','m','S')
), objects AS (
 SELECT nspname AS ns, 'schema' AS kind,nspname AS name,NULL::text AS parent,
 jsonb_build_object('definition',NULL) AS data,NULL::text AS estimate
 FROM pg_namespace WHERE nspname=ANY($1::text[])
 UNION ALL
 SELECT ns,kind,relname,NULL,jsonb_build_object('definition',CASE
 WHEN kind='view' THEN pg_get_viewdef(oid,false)
 WHEN kind='sequence' THEN (SELECT jsonb_build_array(format_type(seqtypid,NULL),seqstart::text,seqincrement::text,seqmin::text,seqmax::text,seqcache::text,seqcycle)::text FROM pg_sequence WHERE seqrelid=oid) END),
 CASE WHEN kind='table' THEN reltuples::text END FROM relations
 UNION ALL
 SELECT r.ns,'column',a.attname,r.relname,
 jsonb_build_object('ordinal',a.attnum,'type',format_type(a.atttypid,a.atttypmod),
 'precision',coalesce(i.numeric_precision,i.character_maximum_length,i.datetime_precision)::text,
 'scale',i.numeric_scale::text,'nullable',NOT a.attnotnull,'default',pg_get_expr(d.adbin,d.adrelid),
 'identity',a.attidentity,'generated',a.attgenerated),NULL
 FROM relations r JOIN pg_attribute a ON a.attrelid=r.oid
 LEFT JOIN pg_attrdef d ON d.adrelid=r.oid AND d.adnum=a.attnum
 LEFT JOIN information_schema.columns i ON i.table_schema=r.ns AND i.table_name=r.relname AND i.column_name=a.attname
 WHERE a.attnum>0 AND NOT a.attisdropped AND r.kind<>'sequence'
 UNION ALL
 SELECT r.ns,'constraint',c.conname,r.relname,
 jsonb_build_object('type',c.contype,'definition',pg_get_constraintdef(c.oid,false),
 'columns',ARRAY(SELECT a.attname FROM unnest(c.conkey) WITH ORDINALITY k(num,ord) JOIN pg_attribute a ON a.attrelid=r.oid AND a.attnum=k.num ORDER BY k.ord),
 'target',CASE WHEN t.oid IS NOT NULL THEN jsonb_build_object('schema',t.ns,'kind',t.kind,'name',t.relname) END,
 'targetColumns',ARRAY(SELECT a.attname FROM unnest(c.confkey) WITH ORDINALITY k(num,ord) JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=k.num ORDER BY k.ord),
 'onDelete',c.confdeltype,'onUpdate',c.confupdtype,'deferrable',c.condeferrable,'deferred',c.condeferred,'validated',c.convalidated),NULL
 FROM relations r JOIN pg_constraint c ON c.conrelid=r.oid LEFT JOIN relations t ON t.oid=c.confrelid
 UNION ALL
 SELECT r.ns,'index',ic.relname,r.relname,
 jsonb_build_object('definition',pg_get_indexdef(i.indexrelid),'unique',i.indisunique,'valid',i.indisvalid,
 'method',am.amname,'keys',ARRAY(SELECT pg_get_indexdef(i.indexrelid,k,false) FROM generate_series(1,i.indnkeyatts) k ORDER BY k),
 'include',ARRAY(SELECT pg_get_indexdef(i.indexrelid,k,false) FROM generate_series(i.indnkeyatts+1,i.indnatts) k ORDER BY k),
 'predicate',pg_get_expr(i.indpred,i.indrelid),'nullsNotDistinct',i.indnullsnotdistinct),NULL
 FROM relations r JOIN pg_index i ON i.indrelid=r.oid JOIN pg_class ic ON i.indexrelid=ic.oid JOIN pg_am am ON ic.relam=am.oid
 UNION ALL
 SELECT n.nspname,'type',t.typname,NULL,
 jsonb_build_object('category',t.typtype,'values',ARRAY(SELECT e.enumlabel FROM pg_enum e WHERE e.enumtypid=t.oid ORDER BY e.enumsortorder)),NULL
 FROM pg_type t JOIN pg_namespace n ON t.typnamespace=n.oid WHERE n.nspname=ANY($1::text[]) AND t.typtype IN ('e','d','r')
)
SELECT jsonb_strip_nulls(jsonb_build_object('schema',ns,'kind',kind,'name',name,'parent',parent)) AS ref,
 data || jsonb_build_object('kind',kind) AS data,estimate FROM objects`;

const dependencySQL = `
WITH rel AS (
 SELECT c.oid,c.relname,n.nspname AS ns,c.relkind FROM pg_class c JOIN pg_namespace n ON c.relnamespace=n.oid WHERE n.nspname=ANY($1::text[])
)
SELECT jsonb_build_object('schema',v.ns,'name',v.relname,'kind','view') AS "from",
 jsonb_strip_nulls(jsonb_build_object('schema',r.ns,'name',coalesce(a.attname,r.relname),'parent',CASE WHEN a.attname IS NOT NULL THEN r.relname END,
 'kind',CASE WHEN a.attname IS NOT NULL THEN 'column' WHEN r.relkind IN ('v','m') THEN 'view' ELSE 'table' END)) AS "dependsOn",'view' AS via
 FROM rel v JOIN pg_rewrite w ON w.ev_class=v.oid JOIN pg_depend d ON d.objid=w.oid AND d.classid='pg_rewrite'::regclass AND d.refclassid='pg_class'::regclass
 JOIN rel r ON r.oid=d.refobjid LEFT JOIN pg_attribute a ON a.attrelid=r.oid AND a.attnum=d.refobjsubid WHERE v.oid<>r.oid
 UNION ALL
 SELECT jsonb_build_object('schema',r.ns,'parent',r.relname,'name',a.attname,'kind','column'),
 jsonb_build_object('schema',n.nspname,'name',t.typname,'kind','type'),'type'
 FROM rel r JOIN pg_attribute a ON a.attrelid=r.oid JOIN pg_type raw ON raw.oid=a.atttypid
 JOIN pg_type t ON t.oid=CASE WHEN raw.typelem<>0 THEN raw.typelem ELSE raw.oid END JOIN pg_namespace n ON t.typnamespace=n.oid
 WHERE n.nspname=ANY($1::text[]) AND a.attnum>0 AND NOT a.attisdropped
 UNION ALL
 SELECT jsonb_build_object('schema',r.ns,'parent',r.relname,'name',ic.relname,'kind','index'),
 jsonb_build_object('schema',r.ns,'parent',r.relname,'name',a.attname,'kind','column'),'pg_depend'
 FROM rel r JOIN pg_index i ON i.indrelid=r.oid JOIN rel ic ON ic.oid=i.indexrelid
 JOIN pg_attribute a ON a.attrelid=r.oid AND (a.attnum=ANY(i.indkey) OR EXISTS (
 SELECT 1 FROM pg_depend d WHERE d.classid='pg_class'::regclass AND d.refclassid='pg_class'::regclass AND d.objid=ic.oid AND d.refobjid=r.oid AND d.refobjsubid=a.attnum))
 WHERE a.attnum>0 AND NOT a.attisdropped
 UNION ALL
 SELECT jsonb_build_object('schema',s.ns,'name',s.relname,'kind','sequence'),
 jsonb_build_object('schema',r.ns,'parent',r.relname,'name',a.attname,'kind','column'),'pg_depend'
 FROM rel s JOIN pg_depend d ON d.objid=s.oid AND d.classid='pg_class'::regclass AND d.refclassid='pg_class'::regclass
 JOIN rel r ON r.oid=d.refobjid JOIN pg_attribute a ON a.attrelid=r.oid AND a.attnum=d.refobjsubid WHERE s.relkind='S'`;

const context = z.object({
  serverVersion: z.string().regex(/^17\./),
  searchPath: z.string(),
  readOnly: z.literal('on'),
  role: z.literal('sentinel'),
});
const row = entry.extend({ estimate: z.string().nullable() });
const link = z.object({
  from: objectRef,
  dependsOn: objectRef,
  via: z.enum(['type', 'view', 'pg_depend']),
});
export type RawCatalog = {
  context: z.infer<typeof context>;
  rows: z.infer<typeof row>[];
  links: z.infer<typeof link>[];
};
export interface SnapshotReader {
  capture(query: Query, schemas: string[]): Promise<RawCatalog>;
}
export const catalogReader: SnapshotReader = {
  async capture(query, schemas) {
    const meta = await query(
      `SELECT current_setting('server_version') AS "serverVersion",current_setting('search_path') AS "searchPath", current_setting('transaction_read_only') AS "readOnly",current_user AS role`,
    );
    const rows = row.array().parse(await query(catalogSQL, [schemas]));
    const links = link.array().parse(await query(dependencySQL, [schemas]));
    return { context: context.parse(meta[0]), rows, links };
  },
};
export function normalize(raw: RawCatalog): Snapshot {
  const objects: Entry[] = raw.rows
    .map((r) => entry.parse(r))
    .sort((a, b) => compare(key(a.ref), key(b.ref)));
  const nodes = new Map(objects.map((o) => [key(o.ref), o.ref]));
  const edges = new Map<string, Edge>();
  function add(from: Ref, dependsOn: Ref, via: Edge['via']) {
    if (!nodes.has(key(from)) || !nodes.has(key(dependsOn))) return;
    const link = { from, dependsOn, via };
    const evidenceId = hash(link);
    edges.set(evidenceId, { ...link, evidenceId });
  }
  for (const e of raw.links) add(e.from, e.dependsOn, e.via);
  for (const { ref: r, data } of objects) {
    const schema = r.schema;
    if (r.parent) {
      const parent: Ref = { schema, kind: 'table', name: r.parent };
      add(r, nodes.has(key(parent)) ? parent : { ...parent, kind: 'view' }, 'parent');
    } else if (r.kind !== 'schema') add(r, { schema, kind: 'schema', name: schema }, 'parent');
    if (data.kind === 'constraint') {
      for (const name of data.columns)
        add(r, { schema, kind: 'column', name, parent: r.parent }, 'column');
      if (data.target) {
        add(r, data.target, 'foreign-key');
        for (const name of data.targetColumns)
          add(
            r,
            { schema: data.target.schema, kind: 'column', parent: data.target.name, name },
            'foreign-key',
          );
      }
    }
  }
  const body = {
    version: 1,
    serverVersion: raw.context.serverVersion,
    searchPath: raw.context.searchPath,
    objects,
    edges: [...edges.values()].sort((a, b) => compare(canonical(a), canonical(b))),
  };
  return snapshot.parse({ ...body, id: hash(body) });
}
