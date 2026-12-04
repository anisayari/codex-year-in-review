import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { structuredChanges } from './changes.mjs';
import { digest, timestamp } from './metrics.mjs';

export function workspace(cwd) {
  if (!cwd || typeof cwd !== 'string') return;
  const normalized = cwd.replaceAll('\\', '/').replace(/^\/\/\?\//, '').replace(/\/+$/, '');
  return digest(/^[a-z]:/i.test(normalized) ? normalized.toLowerCase() : normalized);
}

export function messageText(item) {
  if (typeof item.content === 'string') return item.content;
  if (!Array.isArray(item.content)) return item.message ?? item.text ?? '';
  return item.content
    .filter(part => ['input_text', 'text', 'Text'].includes(part?.type))
    .map(part => part.text).join('\n');
}

function readIndex(home, prefix, review, read) {
  const pattern = new RegExp('^' + prefix + '(?:_(\\d+))?\\.sqlite$');
  const files = readdirSync(home, { withFileTypes: true })
    .filter(entry => entry.isFile() && pattern.test(entry.name))
    .map(entry => entry.name).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
  if (!files.length) return;
  let database;
  try {
    database = new DatabaseSync(join(home, files[0]), { readOnly: true });
    database.exec('PRAGMA query_only=ON');
    read(database);
  } catch (error) {
    if (error.code !== 'ERR_SQLITE_ERROR') throw error;
    review.warnings.add('A local index was unavailable. Counts use the readable history.');
  } finally {
    database?.close();
  }
}

function columns(db, table) {
  return new Set(db.prepare('PRAGMA table_info(' + table + ')').all().map(row => row.name));
}

export function readState(home, review) {
  readIndex(home, 'state', review, db => {
    const projects = columns(db, 'projects');
    if (projects.has('id') && projects.has('created_at_ms')) {
      const row = db.prepare('SELECT count(DISTINCT id) AS count FROM projects WHERE created_at_ms >= ? AND created_at_ms < ?')
        .get(review.start, review.end);
      review.projects = row.count;
    }
    const available = columns(db, 'threads');
    if (!available.has('id')) return;
    const fields = ['id', 'source', 'thread_source', 'originator', 'created_at_ms', 'updated_at_ms',
      'created_at', 'updated_at', 'tokens_used', 'cwd', 'forked_from_id', 'parent_thread_id'];
    const names = fields.filter(field => available.has(field));
    for (const row of db.prepare('SELECT ' + names.join(',') + ' FROM threads').iterate()) {
      const thread = review.thread(row.id);
      if (thread.indexed && row.id !== thread.id) continue;
      // Some schemas only identify child threads through a serialized source.
      const child = /subagent|guardian_review/i.test(row.source) || /subagent|guardian_review/i.test(row.thread_source);
      Object.assign(thread, {
        indexed: true,
        source: row.source, thread_source: row.thread_source, originator: row.originator,
        workspace: workspace(row.cwd),
        created: timestamp(row.created_at_ms ?? row.created_at ?? 0),
        updated: timestamp(row.updated_at_ms ?? row.updated_at ?? 0),
        ledger: Math.max(0, Number(row.tokens_used) || 0),
        inherited: Boolean(row.forked_from_id || row.parent_thread_id || child),
      });
    }
  });
}

export function readMissingItems(home, review, onProgress = () => {}) {
  readIndex(home, 'thread_history', review, db => {
    const items = columns(db, 'thread_items');
    if (!items.has('item_json')) return;
    const turns = columns(db, 'thread_turns');
    const field = ['started_at_ms', 'started_at'].find(name => turns.has(name));
    const turnTimes = field && db.prepare('SELECT turn_id,' + field + ' AS started FROM thread_turns WHERE thread_id=?');
    // Enumerate candidate IDs using the partial user-message index before loading any JSON.
    const ids = new Set([...review.threads.keys(), ...review.aliases.keys()]);
    for (const row of db.prepare("SELECT DISTINCT thread_id FROM thread_items WHERE item_type='userMessage'").iterate()) {
      ids.add(row.thread_id);
    }
    // A worker can leave patch records and a turn without a user message or state row.
    if (turnTimes) {
      for (const row of db.prepare('SELECT DISTINCT thread_id FROM thread_turns').iterate()) ids.add(row.thread_id);
    }
    const missing = [...ids].filter(id => {
      const t = review.thread(id);
      // The state database can lag behind thread_items across New Year.
      // Let the item timestamps below decide what falls inside this year.
      return !t.covered && t.created < review.end;
    });
    const base = 'SELECT thread_id,turn_id,item_id,created_at_ms,item_json FROM thread_items ';
    const inPeriod = ' AND created_at_ms >= ? AND created_at_ms < ?';
    const users = db.prepare(base + "WHERE thread_id=? AND item_type='userMessage'" + inPeriod);
    const order = items.has('rollout_ordinal') ? ' ORDER BY rollout_ordinal' : '';
    const patches = db.prepare(base + "WHERE thread_id=? AND item_type='fileChange'" + inPeriod + order);
    for (const [i, id] of missing.entries()) {
      if (missing.length >= 100 && i % 100 === 0) onProgress(i, missing.length, 'index');
      const thread = review.thread(id);
      // A fork can give copied items a new creation time while retaining the
      // original turn start. Older indexes only have item creation times.
      const starts = new Map();
      if (turnTimes) {
        for (const row of turnTimes.iterate(id)) {
          if (!row.started) continue;
          const started = timestamp(row.started);
          if (started + 1000 < thread.created) thread.inherited = true;
          starts.set(row.turn_id, started);
        }
      }
      const copied = row => thread.turns?.get(row.turn_id)?.copied ||
        Math.min(row.created_at_ms, starts.get(row.turn_id) || Infinity) + 1000 < thread.created;
      for (const row of users.iterate(id, review.start, review.end)) {
        if (copied(row)) continue;
        const item = parseItem(row, review);
        const turn = thread.turns?.get(row.turn_id);
        if (item) review.prompt(thread, row.created_at_ms, messageText(item), {
          id: row.item_id, client: item.clientId, turn: row.turn_id, source: 'index',
          started: turn?.started ?? starts.get(row.turn_id), trigger: turn?.trigger,
        });
      }
      for (const row of patches.iterate(id, review.start, review.end)) {
        if (copied(row)) continue;
        const item = parseItem(row, review);
        if (!isComplete(item?.status)) continue;
        review.patch(thread, row.created_at_ms, row.item_id, structuredChanges(item.changes));
      }
    }
    if (missing.length >= 100) onProgress(missing.length, missing.length, 'index');
  });
}

export function isComplete(status) {
  return /^(completed|succeeded|success)$/i.test(status ?? '');
}

function parseItem(row, review) {
  try {
    return JSON.parse(row.item_json);
  } catch {
    review.warnings.add('Some saved items were incomplete and were skipped.');
  }
}
