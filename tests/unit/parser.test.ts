import { it, expect } from 'vitest';
import { postgresParser } from '../../src/engines/sql-parser.ts';
import { hash } from '../../src/contracts/migration.ts';
const parse = (text: string) =>
  postgresParser.parse({ text, path: 'a.sql', revision: 'a'.repeat(40) }, ['public', 'app']);
it('preserves the verified prefix and full file identity on a later parse failure', async () => {
  const sql = 'alter table t add email text UNIQUE DEFERRABLE INITIALLY DEFERRED;\ninvalid sql';
  const result = await parse(sql);
  expect(result.diagnostics[0]?.source.startLine).toBe(2);
  expect(result.statements[0]?.operations[1]).toMatchObject({
    source: { contentSha256: hash(sql) },
    details: { kind: 'ADD_UNIQUE', deferrable: true, initiallyDeferred: true },
  });
});
it('tracks multibyte spans, quoted identifiers, nested expressions and stable subcommands', async () => {
  const prefix = '-- 💜 ;\nBEGIN;\n';
  const text =
    prefix +
    'ALTER TABLE app."Thing" ADD COLUMN "Case" text DEFAULT lower(\'a;b\'),\n ALTER COLUMN phone TYPE bigint USING phone::bigint; COMMIT;';
  const p = await parse(text);
  const ops = p.statements.flatMap((s) => s.operations);
  expect(ops.map((o) => o.kind)).toEqual([
    'TRANSACTION_CONTROL',
    'ADD_COLUMN',
    'ALTER_COLUMN_TYPE',
    'TRANSACTION_CONTROL',
  ]);
  expect(ops[1]).toMatchObject({
    source: { startByte: Buffer.byteLength(prefix), startLine: 3, endLine: 4 },
    object: { schema: 'app', name: 'Case', parent: 'Thing' },
    details: { default: { text: "lower('a;b')" } },
  });
  expect(ops[2]?.details).toMatchObject({ using: { node: 'TypeCast' } });
  expect(await parse(text)).toEqual(p);
});
it('preserves constraints and index expressions', async () => {
  const p = await parse(
    'alter table A add constraint fk foreign key (i,j) references app.b(x,y) on delete cascade deferrable initially deferred not valid; create unique index concurrently if not exists idx on A (lower(name), i desc) include(j) where i > 0;',
  );
  expect(p.statements[0]?.operations[0]?.details).toMatchObject({
    columns: ['i', 'j'],
    targetColumns: ['x', 'y'],
    deferrable: true,
    initiallyDeferred: true,
    onDelete: 'CASCADE',
    notValid: true,
  });
  expect(p.statements[1]?.operations[0]?.details).toMatchObject({
    unique: true,
    concurrently: true,
    ifNotExists: true,
    keys: [{ text: expect.stringContaining('lower') }, { text: expect.stringContaining('i') }],
    include: ['j'],
    predicate: { text: 'i > 0' },
  });
});
it('covers normalized statement families', async () => {
  const p = await parse(
    "CREATE TYPE abc AS ENUM ('ok'); ALTER TYPE abc ADD VALUE 'new'; create table t(i int primary key, k text unique, v int generated always as (i+1) stored);alter table t add check(i>0),validate constraint c, drop constraint x, alter k set default 'x',alter k drop default, alter k set not null,alter k drop not null,drop column if exists x cascade; alter table t rename column k to j; alter table t rename to b;alter index u rename to v;drop index concurrently v;insert into t values(1);update t set i=2;delete from t where i>3; truncate t; create view v as select i from t;drop view v;drop table t;drop type abc;",
  );
  expect(p.diagnostics).toEqual([]);
  expect(p.statements.flatMap((s) => s.operations.map((o) => o.kind))).toEqual(
    'CREATE_ENUM ALTER_ENUM CREATE_TABLE ADD_PRIMARY_KEY ADD_UNIQUE ADD_CHECK VALIDATE_CONSTRAINT DROP_CONSTRAINT SET_DEFAULT DROP_DEFAULT SET_NOT_NULL DROP_NOT_NULL DROP_COLUMN RENAME_COLUMN RENAME_TABLE RENAME_INDEX DROP_INDEX INSERT_DATA UPDATE_DATA DELETE_DATA TRUNCATE_TABLE CREATE_VIEW DROP_VIEW DROP_TABLE DROP_TYPE'.split(
      ' ',
    ),
  );
});
it('fails closed on procedural SQL, unsafe functions and malformed syntax', async () => {
  const p = await parse(
    "DO $$ BEGIN RAISE NOTICE 'a;b'; END $$; update a set x=pg_read_file('x'); COPY t TO PROGRAM 'anything';",
  );
  expect(p.statements.flatMap((s) => s.operations.map((o) => o.support))).toEqual([
    'UNSUPPORTED',
    'PARTIAL',
    'UNSUPPORTED',
  ]);
  expect((await parse('select 1;\nBAD SQL')).diagnostics[0]).toMatchObject({
    source: { startLine: 2, startByte: 10 },
  });
});
