import ts from 'typescript-ast';
import type { Config } from '../config/analysis.ts';
import type { Reference } from '../contracts/analysis.ts';
import { hash, key, type Ref, type Revision } from '../contracts/migration.ts';
import { matches, refs, type RepositoryReader } from '../integrations/repository.ts';

const excluded =
  /(^|\/)(node_modules|generated|dist|build|coverage|vendor|\.git|\.env[^/]*|secrets?|credentials?)(\/|\.|$)|\.d\.ts$|\.lock$/i;
export async function scan(
  reader: RepositoryReader,
  c: Config,
  revision: Revision,
  objects: Ref[],
  signal?: AbortSignal,
) {
  const references: Reference[] = [],
    limitations = new Set<string>();
  if (!objects.length) return { references, limitations: [] };
  for (const rev of refs(revision)) {
    const names = new Map<string, Ref[]>();
    const alias = (name: string, r: Ref) => {
      const values = names.get(name) ?? [];
      if (!values.some((v) => key(v) === key(r))) values.push(r);
      names.set(name, values);
    };
    for (const r of objects) alias(r.name, r);
    const tree = await reader.listMigrationTree(rev);
    const schema = (p: string) => matches(p, c.repository.schemaPaths);
    const files = tree.files
      .filter(
        (f) =>
          !excluded.test(f.path) &&
          (schema(f.path) ||
            (matches(f.path, c.repository.querySurfaces) && /\.(tsx?|sql|jsx?)$/.test(f.path))),
      )
      .sort((a, b) => Number(schema(b.path)) - Number(schema(a.path)));
    if (files.length > c.analysis.maxSourceFiles || tree.truncated)
      limitations.add('Source scan truncated');
    let budget = 4 * 1024 * 1024;
    for (const f of files.slice(0, c.analysis.maxSourceFiles)) {
      signal?.throwIfAborted();
      if ((f.size ?? Infinity) > budget || references.length >= 500) {
        limitations.add('Source scan budget exceeded');
        break;
      }
      let text: string;
      try {
        text = await reader.readRevisionFile(rev.repository, f);
      } catch {
        signal?.throwIfAborted();
        limitations.add('Unreadable query surface');
        continue;
      }
      budget -= Buffer.byteLength(text);
      const contentSha256 = hash(text);
      function record(
        object: Ref,
        startLine: number,
        type: Reference['type'],
        confidence: Reference['confidence'],
      ) {
        if (references.length < 500)
          references.push({
            object,
            source: { path: f.path, revision: rev.sha, contentSha256, startLine, endLine: startLine },
            type,
            confidence,
          });
        else limitations.add('Reference limit reached');
      }
      if (schema(f.path)) {
        const lines = text.split('\n');
        let model = '',
          fields: { name: string; db: string; line: number }[] = [],
          table = '',
          start = 0;
        for (const [i, line] of lines.entries()) {
          const match = line.match(/^\s*(?:model|view)\s+(\w+)\s*\{/);
          if (match) {
            model = table = match[1]!;
            start = i + 1;
            fields = [];
            continue;
          }
          if (!model) continue;
          const mapping = line.match(/^\s*@@map\("([^"]+)"\)/);
          if (mapping) table = mapping[1]!;
          const field = line.match(/^\s*(\w+)\s+\w+/);
          if (field)
            fields.push({
              name: field[1]!,
              db: line.match(/@map\("([^"]+)"\)/)?.[1] ?? field[1]!,
              line: i + 1,
            });
          if (/^\s*}/.test(line)) {
            for (const r of objects) {
              if (r.kind === 'table' && r.name === table) {
                alias(model, r);
                alias(model[0]!.toLowerCase() + model.slice(1), r);
                record(r, start, model === table ? 'PRISMA_MODEL' : 'PRISMA_MAPPING', 'DIRECT');
              }
              if (r.parent === table)
                for (const field of fields)
                  if (r.name === field.db) {
                    alias(field.name, r);
                    record(
                      r,
                      field.line,
                      field.name === field.db ? 'PRISMA_MODEL' : 'PRISMA_MAPPING',
                      'DIRECT',
                    );
                  }
            }
            model = '';
          }
        }
        continue;
      }
      function sql(value: string, line: number) {
        for (const [i, s] of value.split('\n').entries())
          for (const token of s.matchAll(/"([^"]+)"|[a-zA-Z_]\w*/g)) {
            for (const r of names.get(token[1] ?? token[0].toLowerCase()) ?? [])
              record(r, line + i, 'RAW_SQL', 'HEURISTIC');
          }
      }
      if (f.path.endsWith('.sql')) {
        sql(text, 1);
        continue;
      }
      const source = ts.createSourceFile(f.path, text, ts.ScriptTarget.Latest, true);
      function visit(n: ts.Node) {
        if (ts.isIdentifier(n) || ts.isStringLiteralLike(n) || ts.isTemplateLiteralToken(n)) {
          const line = source.getLineAndCharacterOfPosition(n.getStart(source)).line + 1;
          for (const r of names.get(n.text) ?? [])
            record(
              r,
              line,
              'TYPESCRIPT',
              ts.isPropertyAccessExpression(n.parent) && n.parent.name === n ? 'DIRECT' : 'HEURISTIC',
            );
          if (!ts.isIdentifier(n) && /\b(select|insert|update|delete|from|where|join)\b/i.test(n.text))
            sql(n.text, line);
        }
        ts.forEachChild(n, visit);
      }
      visit(source);
    }
  }
  return { references, limitations: [...limitations] };
}
