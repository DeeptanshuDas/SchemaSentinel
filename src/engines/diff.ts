import { canonical, compare, key, type Ref, type Operation } from '../contracts/migration.ts';
import type { Change, Entry, Snapshot, Edge } from '../contracts/analysis.ts';

export function matchesObject(a: Ref, b: Ref) {
  return (
    a.schema === b.schema &&
    a.kind === b.kind &&
    a.name === b.name &&
    (a.parent === b.parent || (a.kind === 'index' && (!a.parent || !b.parent)))
  );
}
export function graph(...snapshots: Snapshot[]) {
  const nodes = new Map<string, Ref>(),
    edges = new Map<string, Edge>();
  for (const s of snapshots) {
    for (const { ref } of s.objects) nodes.set(key(ref), ref);
    for (const e of s.edges) edges.set(e.evidenceId, e);
  }
  return {
    nodes: [...nodes.values()].sort((a, b) => compare(key(a), key(b))),
    edges: [...edges.values()].sort((a, b) => compare(a.evidenceId, b.evidenceId)),
  };
}
export function dependents(edges: Edge[], roots: Ref[], depth = 8) {
  const reverse = new Map<string, Ref[]>();
  for (const e of edges) {
    const k = key(e.dependsOn);
    if (!reverse.has(k)) reverse.set(k, []);
    reverse.get(k)!.push(e.from);
  }
  const seen = new Set(roots.map(key)),
    result: Ref[] = [];
  let frontier = roots;
  for (let i = 0; i < Math.min(depth, 32) && frontier.length; i++) {
    const next: Ref[] = [];
    for (const r of frontier)
      for (const v of reverse.get(key(r)) ?? []) {
        if (!seen.has(key(v))) {
          seen.add(key(v));
          next.push(v);
          result.push(v);
        }
      }
    frontier = next;
  }
  return result.sort((a, b) => compare(key(a), key(b)));
}
function relates(o: Operation, r: Ref) {
  const t = o.object,
    d = o.details;
  if (
    !t ||
    t.schema !== r.schema ||
    ['UPDATE_DATA', 'DELETE_DATA', 'INSERT_DATA', 'TRUNCATE_TABLE'].includes(o.kind)
  )
    return false;
  if (matchesObject(t, r)) return true;
  if (t.kind === 'table' && t.name === r.parent) {
    if (['CREATE_TABLE', 'DROP_TABLE', 'RENAME_TABLE'].includes(o.kind)) return true;
    if (
      r.kind === 'constraint' &&
      ['ADD_UNIQUE', 'ADD_PRIMARY_KEY', 'ADD_FOREIGN_KEY', 'ADD_CHECK'].includes(o.kind)
    )
      return true;
    if (r.kind === 'index' && ['ADD_UNIQUE', 'ADD_PRIMARY_KEY', 'CREATE_INDEX'].includes(o.kind))
      return true;
  }
  if (t.kind === 'constraint' && r.kind === 'index' && t.parent === r.parent && t.name === r.name)
    return true;
  return 'newName' in d && d.newName === r.name && t.kind === r.kind && t.parent === r.parent;
}
export function diff(a: Snapshot, b: Snapshot, ops: Operation[]): Change[] {
  const changes: Change[] = [];
  const remaining = new Map(b.objects.map((o) => [key(o.ref), o]));
  const deps = (s: Snapshot, r: Ref) =>
    s.edges
      .filter((e) => key(e.from) === key(r))
      .map((e) => e.evidenceId)
      .sort();
  function add(
    before: Entry | null,
    after: Entry | null,
    action: Change['action'],
    renames: Operation[] = [],
  ) {
    const refs = [before?.ref, after?.ref].filter((v): v is Ref => !!v);
    const associated = ops.filter((o) => renames.includes(o) || refs.some((r) => relates(o, r)));
    const evidenceIds = [a.id, b.id];
    // A rename can rewrite the deparsed definition of a referencing view or index.
    if (!associated.length && before && after) {
      for (const o of ops) {
        if (!o.object || !('newName' in o.details)) continue;
        const edge = a.edges.find(
          (e) => matchesObject(e.from, before.ref) && matchesObject(e.dependsOn, o.object!),
        );
        const renamed = { ...o.object, name: o.details.newName };
        const successor = b.edges.find(
          (e) => matchesObject(e.from, after.ref) && matchesObject(e.dependsOn, renamed),
        );
        if (edge && successor) {
          associated.push(o);
          evidenceIds.push(edge.evidenceId, successor.evidenceId);
        }
      }
    }
    changes.push({
      before,
      after,
      action,
      operationIds: associated.map((o) => o.id),
      evidenceIds,
      observation: 'CATALOG_OBSERVED',
      uncertainRename: false,
    });
  }
  for (const before of a.objects) {
    let r = before.ref;
    const renames: Operation[] = [];
    for (const o of ops) {
      if (!o.object || !('newName' in o.details) || o.object.schema !== r.schema) continue;
      if (matchesObject(o.object, r)) {
        r = { ...r, name: o.details.newName };
        renames.push(o);
      } else if (o.kind === 'RENAME_TABLE' && r.parent === o.object.name) {
        r = { ...r, parent: o.details.newName };
        renames.push(o);
      }
    }
    const after = remaining.get(key(r)) ?? remaining.get(key(before.ref));
    if (!after) {
      add(before, null, 'REMOVED');
      continue;
    }
    remaining.delete(key(after.ref));
    if (key(before.ref) !== key(after.ref)) add(before, after, 'RENAMED', renames);
    else if (canonical(before.data) !== canonical(after.data)) {
      if (
        before.data.kind === 'constraint' &&
        after.data.kind === 'constraint' &&
        before.data.validated !== after.data.validated
      )
        add(before, after, after.data.validated ? 'VALIDATED' : 'UNVALIDATED');
      else add(before, after, 'CHANGED');
    } else if (canonical(deps(a, r)) !== canonical(deps(b, r))) add(before, after, 'DEPENDENCIES');
  }
  for (const after of remaining.values()) add(null, after, 'ADDED');
  for (const removed of changes.filter((c) => c.action === 'REMOVED')) {
    const old = removed.before!.ref;
    for (const c of changes)
      if (c.action === 'ADDED') {
        const next = c.after!.ref;
        if (old.kind === next.kind && old.parent === next.parent && old.schema === next.schema)
          removed.uncertainRename = c.uncertainRename = true;
      }
  }
  return changes;
}
