import {
  parse,
  hasSqlDetails,
  type Node,
  type ParseResult,
  type RangeVar,
  type Constraint,
  type ColumnDef,
} from 'libpg-query';
import { deparseSync } from 'pgsql-deparser';
import {
  hash,
  operation,
  type Operation,
  type Source,
  type Diagnostic,
  type Details,
  type Ref,
  type Column,
} from '../contracts/migration.ts';

export type Input = { path: string; revision: string; text: string };
export type Statement = { sql: string; operations: Operation[] };
export type Parsed = { statements: Statement[]; diagnostics: Diagnostic[] };
export interface SqlParser {
  parse(input: Input, schemas: string[]): Promise<Parsed>;
}
const strings = (list?: Node[]) => list?.map((n) => ('String' in n ? (n.String.sval ?? '') : '')) ?? [];
const actions: Record<string, string> = {
  a: 'NO ACTION',
  r: 'RESTRICT',
  c: 'CASCADE',
  n: 'SET NULL',
  d: 'SET DEFAULT',
};
const nodeName = (n: Node) => Object.keys(n)[0]!;
function expr(n: Node) {
  return { text: deparseSync(n).trim(), node: nodeName(n), astHash: hash(n) };
}
const optional = (n?: Node) => (n ? expr(n) : undefined);
function column(def: ColumnDef): Column {
  const constraints = def.constraints?.flatMap((n) => ('Constraint' in n ? [n.Constraint] : [])) ?? [];
  const find = (name: string) => constraints.find((c) => c.contype === name);
  return {
    name: def.colname!,
    type: expr({ TypeName: def.typeName! }).text,
    nullable: !find('CONSTR_NOTNULL') && !find('CONSTR_PRIMARY') && !find('CONSTR_IDENTITY'),
    default: optional(find('CONSTR_DEFAULT')?.raw_expr),
    generated: optional(find('CONSTR_GENERATED')?.raw_expr),
    identity: find('CONSTR_IDENTITY')?.generated_when,
  };
}

// Reject the entire statement when any nested expression has unmodeled effects.
const functions = new Set([
  'lower',
  'upper',
  'length',
  'char_length',
  'trim',
  'btrim',
  'now',
  'abs',
  'round',
  'gen_random_uuid',
  'concat',
  'count',
  'sum',
  'max',
  'min',
  'date_trunc',
  'substring',
  'replace',
  'to_timestamp',
]);
function permitted(value: unknown, schemas: string[]): boolean {
  if (!value || typeof value !== 'object') return true;
  if (Array.isArray(value)) return value.every((n) => permitted(n, schemas));
  const obj = value as Record<string, unknown>;
  if (obj.funcname) {
    const names = strings(obj.funcname as Node[]);
    if (
      !functions.has(names.at(-1)!) ||
      (names.length > 1 && !(names.length === 2 && names[0] === 'pg_catalog'))
    )
      return false;
  }
  if (obj.schemaname && !schemas.includes(String(obj.schemaname))) return false;
  if (
    obj.catalogname ||
    obj.tableSpaceName ||
    obj.tablespacename ||
    obj.intoClause ||
    obj.withClause ||
    obj.inhRelations ||
    obj.partspec ||
    obj.partbound ||
    obj.ofTypename ||
    (obj.accessMethod &&
      !['btree', 'hash', 'gin', 'gist', 'brin', 'spgist', 'heap'].includes(String(obj.accessMethod)))
  )
    return false;
  if (obj.relpersistence && obj.relpersistence !== 'p') return false;
  if (obj.names && Array.isArray(obj.names)) {
    const names = strings(obj.names);
    if (names.length > 2 || (names.length === 2 && !['pg_catalog', ...schemas].includes(names[0]!)))
      return false;
  }
  return Object.entries(obj).every(
    ([k, v]) =>
      ![
        'RangeTableFunc',
        'RangeFunction',
        'XmlExpr',
        'JsonTable',
        'SubLink',
        'NextValueExpr',
        'SQLBody',
        'CallStmt',
        'TableLikeClause',
        'CreateForeignTableStmt',
      ].includes(k) && permitted(v, schemas),
  );
}
export function normalize(stmt: Node, source: Source, schemas: string[]): Operation[] {
  const out: Operation[] = [];
  const schema = schemas[0]!;
  const rel = (r: RangeVar, kind: Ref['kind'] = 'table'): Ref => ({
    schema: r.schemaname ?? schema,
    kind,
    name: r.relname!,
  });
  const named = (list: Node[], kind: Ref['kind']): Ref => {
    const parts = strings(list);
    if (parts.length > 2 || !parts.at(-1)) throw Error('Unsupported qualification');
    return { schema: parts.at(-2) ?? schema, name: parts.at(-1)!, kind };
  };
  const allowed = permitted(stmt, schemas);
  function emit(object: Ref | null, details: Details) {
    const support =
      details.kind === 'UNKNOWN'
        ? 'UNSUPPORTED'
        : !allowed || (object && !schemas.includes(object.schema))
          ? 'PARTIAL'
          : 'SUPPORTED';
    const id = hash([
      source.contentSha256,
      source.path,
      source.statementIndex,
      out.length,
      object,
      details,
    ]);
    out.push(operation.parse({ id, source, object, kind: details.kind, details, support }));
  }
  function unknown(node: string, ref: Ref | null = null) {
    emit(ref, { kind: 'UNKNOWN', node });
  }
  function child(r: RangeVar, kind: Ref['kind'], name: string): Ref {
    return { ...rel(r, kind), parent: r.relname, name };
  }
  function constraint(r: RangeVar, c: Constraint, col?: string) {
    const kind = (
      {
        CONSTR_PRIMARY: 'ADD_PRIMARY_KEY',
        CONSTR_UNIQUE: 'ADD_UNIQUE',
        CONSTR_CHECK: 'ADD_CHECK',
        CONSTR_FOREIGN: 'ADD_FOREIGN_KEY',
      } as const
    )[c.contype as 'CONSTR_PRIMARY' | 'CONSTR_UNIQUE' | 'CONSTR_CHECK' | 'CONSTR_FOREIGN'];
    if (!kind) {
      if (
        ![
          'CONSTR_NOTNULL',
          'CONSTR_NULL',
          'CONSTR_GENERATED',
          'CONSTR_IDENTITY',
          'CONSTR_DEFAULT',
        ].includes(c.contype!)
      )
        unknown(c.contype!, rel(r));
      return;
    }
    emit(c.conname ? child(r, 'constraint', c.conname) : rel(r), {
      kind,
      columns: col ? [col] : strings(c.keys ?? c.fk_attrs),
      check: optional(c.raw_expr),
      target: c.pktable ? rel(c.pktable) : undefined,
      targetColumns: c.pktable ? strings(c.pk_attrs) : undefined,
      onDelete: actions[c.fk_del_action!],
      onUpdate: actions[c.fk_upd_action!],
      deferrable: !!c.deferrable,
      initiallyDeferred: !!c.initdeferred,
      notValid: !!c.skip_validation,
      nullsNotDistinct: !!c.nulls_not_distinct,
    });
  }
  function inline(r: RangeVar, def: ColumnDef) {
    let previous: Constraint | undefined;
    for (const n of def.constraints ?? []) {
      if (!('Constraint' in n)) {
        unknown(nodeName(n), rel(r));
        continue;
      }
      const kind = n.Constraint.contype;
      if (previous && kind?.startsWith('CONSTR_ATTR_')) {
        if (kind === 'CONSTR_ATTR_DEFERRED') {
          previous.initdeferred = true;
          previous.deferrable = true;
        } else if (kind === 'CONSTR_ATTR_IMMEDIATE') previous.initdeferred = false;
        else if (kind === 'CONSTR_ATTR_DEFERRABLE' || kind === 'CONSTR_ATTR_NOT_DEFERRABLE')
          previous.deferrable = kind === 'CONSTR_ATTR_DEFERRABLE';
        else unknown(kind, rel(r));
        continue;
      }
      if (previous) constraint(r, previous, def.colname);
      previous = { ...n.Constraint };
    }
    if (previous) constraint(r, previous, def.colname);
  }
  if ('CreateStmt' in stmt) {
    const s = stmt.CreateStmt,
      r = s.relation!,
      elements = s.tableElts ?? [];
    emit(rel(r), {
      kind: 'CREATE_TABLE',
      ifNotExists: !!s.if_not_exists,
      columns: elements.flatMap((n) => ('ColumnDef' in n ? [column(n.ColumnDef)] : [])),
    });
    for (const n of elements) {
      if ('Constraint' in n) constraint(r, n.Constraint);
      else if ('ColumnDef' in n) inline(r, n.ColumnDef);
      else unknown(nodeName(n), rel(r));
    }
  } else if ('AlterTableStmt' in stmt) {
    const s = stmt.AlterTableStmt,
      r = s.relation!;
    if (s.objtype !== 'OBJECT_TABLE') unknown(s.objtype!, rel(r));
    else
      for (const cmd of s.cmds ?? []) {
        if (!('AlterTableCmd' in cmd)) {
          unknown(nodeName(cmd));
          continue;
        }
        const a = cmd.AlterTableCmd,
          d = a.def,
          def = d && 'ColumnDef' in d ? d.ColumnDef : undefined;
        const flags = {
          ifExists: !!(a.missing_ok || s.missing_ok),
          cascade: a.behavior === 'DROP_CASCADE',
        };
        const col = child(r, 'column', a.name!);
        switch (a.subtype) {
          case 'AT_AddColumn':
            emit(child(r, 'column', def!.colname!), {
              kind: 'ADD_COLUMN',
              ...column(def!),
              ifNotExists: !!a.missing_ok,
              ifExists: !!s.missing_ok,
            });
            inline(r, def!);
            break;
          case 'AT_DropColumn':
            emit(col, { kind: 'DROP_COLUMN', ...flags });
            break;
          case 'AT_AlterColumnType':
            emit(col, {
              kind: 'ALTER_COLUMN_TYPE',
              type: expr({ TypeName: def!.typeName! }).text,
              using: optional(def!.raw_default),
              ...flags,
            });
            break;
          case 'AT_ColumnDefault':
            emit(
              col,
              d
                ? { kind: 'SET_DEFAULT', default: expr(d), ...flags }
                : { kind: 'DROP_DEFAULT', ...flags },
            );
            break;
          case 'AT_SetNotNull':
          case 'AT_DropNotNull':
            emit(col, {
              kind: a.subtype === 'AT_SetNotNull' ? 'SET_NOT_NULL' : 'DROP_NOT_NULL',
              ...flags,
            });
            break;
          case 'AT_AddConstraint':
            if (d && 'Constraint' in d) constraint(r, d.Constraint);
            else unknown(a.subtype, rel(r));
            break;
          case 'AT_ValidateConstraint':
          case 'AT_DropConstraint':
            emit(child(r, 'constraint', a.name!), {
              kind: a.subtype === 'AT_DropConstraint' ? 'DROP_CONSTRAINT' : 'VALIDATE_CONSTRAINT',
              ...flags,
            });
            break;
          default:
            unknown(a.subtype!, rel(r));
        }
      }
  } else if ('DropStmt' in stmt) {
    const s = stmt.DropStmt;
    const types: Record<string, [Ref['kind'], 'DROP_TABLE' | 'DROP_TYPE' | 'DROP_VIEW' | 'DROP_INDEX']> =
      {
        OBJECT_TABLE: ['table', 'DROP_TABLE'],
        OBJECT_INDEX: ['index', 'DROP_INDEX'],
        OBJECT_VIEW: ['view', 'DROP_VIEW'],
        OBJECT_TYPE: ['type', 'DROP_TYPE'],
      };
    const type = types[s.removeType!];
    if (type)
      for (const n of s.objects ?? [])
        emit(named('List' in n ? n.List.items! : 'TypeName' in n ? n.TypeName.names! : [], type[0]), {
          kind: type[1],
          ifExists: !!s.missing_ok,
          cascade: s.behavior === 'DROP_CASCADE',
          concurrently: !!s.concurrent,
        });
    else unknown(s.removeType!);
  } else if ('RenameStmt' in stmt) {
    const s = stmt.RenameStmt,
      r = s.relation!,
      flags = { newName: s.newname!, ifExists: !!s.missing_ok };
    switch (s.renameType) {
      case 'OBJECT_TABLE':
        emit(rel(r), { kind: 'RENAME_TABLE', ...flags });
        break;
      case 'OBJECT_COLUMN':
        emit(child(r, 'column', s.subname!), { kind: 'RENAME_COLUMN', ...flags });
        break;
      case 'OBJECT_INDEX':
        emit(rel(r, 'index'), { kind: 'RENAME_INDEX', ...flags });
        break;
      default:
        unknown(s.renameType!);
    }
  } else if ('IndexStmt' in stmt) {
    const s = stmt.IndexStmt,
      r = s.relation!;
    emit(s.idxname ? child(r, 'index', s.idxname) : rel(r), {
      kind: 'CREATE_INDEX',
      unique: !!s.unique,
      concurrently: !!s.concurrent,
      ifNotExists: !!s.if_not_exists,
      nullsNotDistinct: !!s.nulls_not_distinct,
      method: s.accessMethod!,
      keys: s.indexParams!.map(expr),
      include: (s.indexIncludingParams ?? []).map((n) => ('IndexElem' in n ? n.IndexElem.name! : '')),
      predicate: optional(s.whereClause),
    });
  } else if ('CreateEnumStmt' in stmt) {
    const s = stmt.CreateEnumStmt;
    emit(named(s.typeName!, 'type'), { kind: 'CREATE_ENUM', values: strings(s.vals) });
  } else if ('AlterEnumStmt' in stmt) {
    const s = stmt.AlterEnumStmt;
    emit(named(s.typeName!, 'type'), {
      kind: 'ALTER_ENUM',
      values: [s.newVal!],
      oldValue: s.oldVal,
      neighbor: s.newValNeighbor,
      after: !!s.newValIsAfter,
      ifNotExists: !!s.skipIfNewValExists,
    });
  } else if ('ViewStmt' in stmt) {
    const s = stmt.ViewStmt;
    emit(rel(s.view!, 'view'), { kind: 'CREATE_VIEW', query: expr(s.query!) });
  } else if (
    'CreateSchemaStmt' in stmt &&
    stmt.CreateSchemaStmt.schemaname &&
    !stmt.CreateSchemaStmt.authrole &&
    !stmt.CreateSchemaStmt.schemaElts
  ) {
    const name = stmt.CreateSchemaStmt.schemaname;
    emit(
      { schema: name, kind: 'schema', name },
      { kind: 'CREATE_SCHEMA', ifNotExists: !!stmt.CreateSchemaStmt.if_not_exists },
    );
  } else if ('TruncateStmt' in stmt) {
    for (const n of stmt.TruncateStmt.relations ?? [])
      if ('RangeVar' in n)
        emit(rel(n.RangeVar), {
          kind: 'TRUNCATE_TABLE',
          cascade: stmt.TruncateStmt.behavior === 'DROP_CASCADE',
        });
  } else if ('UpdateStmt' in stmt || 'DeleteStmt' in stmt || 'InsertStmt' in stmt) {
    const s =
      'UpdateStmt' in stmt ? stmt.UpdateStmt : 'InsertStmt' in stmt ? stmt.InsertStmt : stmt.DeleteStmt;
    const predicate = optional('whereClause' in s ? s.whereClause : undefined);
    emit(rel(s.relation!), {
      kind: 'UpdateStmt' in stmt ? 'UPDATE_DATA' : 'InsertStmt' in stmt ? 'INSERT_DATA' : 'DELETE_DATA',
      predicate,
      unconditional: !predicate,
      assignments:
        'UpdateStmt' in stmt
          ? stmt.UpdateStmt.targetList!.map(expr)
          : 'InsertStmt' in stmt && stmt.InsertStmt.selectStmt
            ? [expr(stmt.InsertStmt.selectStmt)]
            : [],
    });
  } else if (
    'TransactionStmt' in stmt &&
    [
      'TRANS_STMT_BEGIN',
      'TRANS_STMT_START',
      'TRANS_STMT_COMMIT',
      'TRANS_STMT_ROLLBACK',
      'TRANS_STMT_SAVEPOINT',
      'TRANS_STMT_RELEASE',
      'TRANS_STMT_ROLLBACK_TO',
    ].includes(stmt.TransactionStmt.kind!)
  ) {
    emit(null, { kind: 'TRANSACTION_CONTROL', action: stmt.TransactionStmt.kind! });
  } else unknown(nodeName(stmt));
  if (!out.length) unknown(nodeName(stmt));
  return out;
}

export const postgresParser: SqlParser = {
  async parse({ path, revision, text }, schemas) {
    const bytes = Buffer.from(text),
      contentSha256 = hash(bytes);
    const lines = [0];
    for (let i = 0; i < bytes.length; i++) if (bytes[i] === 10) lines.push(i + 1);
    const line = (offset: number) => {
      let lo = 0,
        hi = lines.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (lines[mid]! <= offset) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };
    const base = { path, revision, contentSha256 };
    let tree: ParseResult;
    try {
      if (text.includes('\0')) throw Error('Invalid byte');
      tree = await parse(text);
    } catch (e) {
      const position =
        hasSqlDetails(e) && e.sqlDetails.cursorPosition >= 0 ? e.sqlDetails.cursorPosition : undefined;
      const startByte =
        position === undefined ? undefined : Buffer.byteLength([...text].slice(0, position).join(''));
      const startLine = startByte === undefined ? null : line(startByte);
      const message = hasSqlDetails(e)
        ? e.sqlDetails.message.split(/ at or near |["']/)[0]!.slice(0, 120)
        : 'Invalid PostgreSQL input';
      // Salvage only an independently parseable prefix. Never execute a file with diagnostics.
      const diagnostics: Diagnostic[] = [
        { message, position, source: { ...base, startByte, startLine, endLine: startLine } },
      ];
      if (startByte !== undefined) {
        let end = bytes.lastIndexOf(59, startByte);
        for (let tries = 0; tries < 8 && end > 0; tries++) {
          const prefix = bytes.subarray(0, end + 1).toString();
          try {
            await parse(prefix);
            const partial = await postgresParser.parse({ text: prefix, path, revision }, schemas);
            for (const s of partial.statements)
              for (const o of s.operations) {
                o.source.contentSha256 = contentSha256;
                o.id = hash([contentSha256, o.id]);
              }
            return {
              statements: partial.statements,
              diagnostics: [...partial.diagnostics, ...diagnostics],
            };
          } catch {
            end = bytes.lastIndexOf(59, end - 1);
          }
        }
      }
      return { statements: [], diagnostics };
    }
    if (Math.floor(tree.version! / 10000) !== 17) throw Error('Incompatible PostgreSQL parser');
    const statements: Statement[] = [],
      diagnostics: Diagnostic[] = [];
    for (const [statementIndex, raw] of (tree.stmts ?? []).entries()) {
      const start = raw.stmt_location ?? 0,
        endByte = raw.stmt_len ? start + raw.stmt_len : bytes.length;
      const sql = bytes.subarray(start, endByte).toString();
      const startByte = start + Buffer.byteLength(sql) - Buffer.byteLength(sql.trimStart());
      const source = {
        ...base,
        startByte,
        endByte,
        startLine: line(startByte),
        endLine: line(start + Buffer.byteLength(sql.trimEnd()) - 1),
        statementIndex,
      };
      try {
        statements.push({ sql, operations: normalize(raw.stmt!, source, schemas) });
      } catch {
        diagnostics.push({ source, message: 'Unsupported PostgreSQL node ' + nodeName(raw.stmt!) });
      }
    }
    return { statements, diagnostics };
  },
};
