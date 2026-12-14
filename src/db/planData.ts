import { differenceInCalendarDays, endOfMonth, endOfWeek, endOfYear, format, parseISO } from 'date-fns';
import { eq, inArray, sql } from 'drizzle-orm';
import { db } from './client';
import { goalRestDays, progressLogs, surplusCredits, tasks } from './schema';

export type PlanTask = typeof tasks.$inferSelect;
export type PlanTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Rows written on this connection so far. If it has not moved, nothing has been written,
 * so any pure function of the database returns the same answer.
 * If the driver ever returns something unexpected we return a random number, which simply
 * disables every cache and gate built on it (never a stale hit).
 */
export const dbVersion = (): number => {
  const n = db.get<{ n: number }>(sql`select total_changes() as n`)?.n;
  return typeof n === 'number' ? n : Math.random();
};

/** Memoize a read-only function until the database is next written to. */
export function memoByVersion<A extends unknown[], R>(fn: (...args: A) => R) {
  let version: number | null = null;
  const cache = new Map<string, R>();
  return (...args: A): R => {
    const current = dbVersion();
    if (current !== version || cache.size > 50) {
      cache.clear();
      version = current;
    }
    const key = args.join('|');
    if (!cache.has(key)) cache.set(key, fn(...args));
    return cache.get(key)!;
  };
}

/** True when any key in `values` differs from the stored row (used to skip no-op writes). */
export const differs = (row: object, values: object) =>
  Object.entries(values).some(([key, value]) => (row as Record<string, unknown>)[key] !== value);

export function rangeEnd(task: PlanTask): string {
  if (task.deadline) return task.deadline;
  const date = parseISO(task.scheduledDate);
  return format(task.scope === 'weekly' ? endOfWeek(date, { weekStartsOn: 1 }) : task.scope === 'monthly' ? endOfMonth(date) : task.scope === 'yearly' ? endOfYear(date) : date, 'yyyy-MM-dd');
}

// ---------------------------------------------------------------------------
// Root lookups: one index per `all` array instead of rebuilding a Map per call.
// The index is rebuilt automatically if the array's length changes (e.g. after a push).
// ---------------------------------------------------------------------------
type Index = {
  size: number;
  byId: Map<number, PlanTask>;
  roots: Map<number, PlanTask>;
  banks: Map<number, PlanTask>;
  series?: Map<string, PlanTask>;
};
const indexes = new WeakMap<PlanTask[], Index>();

function indexFor(all: PlanTask[]): Index {
  let index = indexes.get(all);
  if (!index || index.size !== all.length) {
    index = { size: all.length, byId: new Map(all.map(t => [t.id, t])), roots: new Map(), banks: new Map() };
    indexes.set(all, index);
  }
  return index;
}

function findRoot(task: PlanTask, index: Index): PlanTask {
  const seen = new Set<number>();
  let root = task;
  while (root.sourceTaskId != null && !seen.has(root.id)) {
    seen.add(root.id);
    const parent = index.byId.get(root.sourceTaskId);
    if (!parent) break;
    root = parent;
  }
  return root;
}

export function planRoot(task: PlanTask, all: PlanTask[]): PlanTask {
  const index = indexFor(all);
  // Only cache for the exact row stored in `all`; copies with edited fields are computed fresh.
  if (index.byId.get(task.id) !== task) return findRoot(task, index);
  let root = index.roots.get(task.id);
  if (!root) {
    root = findRoot(task, index);
    index.roots.set(task.id, root);
  }
  return root;
}

function seriesHeads(index: Index, all: PlanTask[]) {
  if (!index.series) {
    const heads = new Map<string, PlanTask>();
    for (const t of all) {
      if (t.scope !== 'daily' || t.parentId != null || t.sourceTaskId != null || !t.seriesId) continue;
      const head = heads.get(t.seriesId);
      if (!head || t.id < head.id) heads.set(t.seriesId, t);
    }
    index.series = heads;
  }
  return index.series;
}

/** Repeats share a bank, while their actual completion remains per occurrence. */
export function bankRoot(task: PlanTask, all: PlanTask[]): PlanTask {
  const index = indexFor(all);
  const cacheable = index.byId.get(task.id) === task;
  if (cacheable) {
    const hit = index.banks.get(task.id);
    if (hit) return hit;
  }
  const root = planRoot(task, all);
  const result = root.scope !== 'daily' || !root.seriesId ? root : seriesHeads(index, all).get(root.seriesId) ?? root;
  if (cacheable) index.banks.set(task.id, result);
  return result;
}

export function readPlanData(root: PlanTask, today: string, tx: PlanTx | typeof db = db, all = tx.select().from(tasks).all()) {
  const descendants = all.filter(t => bankRoot(t, all).id === root.id);
  const map = new Map(descendants.map(t => [t.id, t]));

  // Only read the logs, credits and receipts that belong to this family.
  const logs: (typeof progressLogs.$inferSelect)[] = [];
  const ids = descendants.map(t => t.id);
  for (let i = 0; i < ids.length; i += 500) {
    for (const log of tx.select().from(progressLogs).where(inArray(progressLogs.taskId, ids.slice(i, i + 500))).all()) {
      if (log.taskId != null && map.has(log.taskId) && log.kind !== 'carry') logs.push(log);
    }
  }

  const byDate: Record<string, number> = {};
  for (const log of logs) {
    const task = map.get(log.taskId!)!;
    const date = log.creditDate ?? (task.scope === 'daily' ? task.scheduledDate : log.appDate ?? log.loggedAt.slice(0, 10));
    byDate[date] = (byDate[date] ?? 0) + log.amount;
  }
  const done = logs.reduce((n, log) => n + log.amount, 0);
  const days = Math.max(1, differenceInCalendarDays(parseISO(rangeEnd(root)), parseISO(today > root.scheduledDate ? today : root.scheduledDate)) + 1);
  const baseline = root.nominalDailyTarget ?? (root.scope === 'daily' ? root.totalProgress ?? 0 : Math.max(0, ((root.totalProgress ?? 0) - done) / days));
  const creditRows = tx.select().from(surplusCredits).where(eq(surplusCredits.ownerId, root.id)).all();
  const credits = creditRows.map(c => ({ date: c.appDate, amount: c.legacy ? c.earned : c.bankRequested ? Math.max(0, (byDate[c.appDate] ?? 0) - c.baseline) : 0 }));
  const receipts = tx.select().from(goalRestDays).where(eq(goalRestDays.ownerId, root.id)).all();
  // Historical coverage remains a receipt; actual work on that date releases it forward.
  const spent = receipts.filter(c => c.appDate < today).reduce((n, c) => n + Math.min(c.covered, Math.max(0, c.target - (byDate[c.appDate] ?? 0))), 0);
  return { root, descendants, byDate, done, baseline, creditRows, credits, receipts, spent };
}