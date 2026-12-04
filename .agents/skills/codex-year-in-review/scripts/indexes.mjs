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
      Object.assign(thread, {
        source: row.source, thread_source: row.thread_source, originator: row.originator,
        workspace: workspace(row.cwd),
        created: timestamp(row.created_at_ms ?? row.created_at ?? 0),
        updated: timestamp(row.updated_at_ms ?? row.updated_at ?? 0),
        ledger: Math.max(0, Number(row.tokens_used) || 0),
        inherited: Boolean(row.forked_from_id || row.parent_thread_id),
      });
    }
  });
}

export function readMissingItems(home, review) {
  readIndex(home, 'thread_history', review, db => {
    if (!columns(db, 'thread_items').has('item_json')) return;
    const base = 'SELECT thread_id,turn_id,item_id,created_at_ms,item_json FROM thread_items ';
    const inPeriod = ' AND created_at_ms >= ? AND created_at_ms < ?';
    const users = db.prepare(base + "WHERE item_type='userMessage'" + inPeriod);
    for (const row of users.iterate(review.start, review.end)) {
      const thread = review.thread(row.thread_id);
      if (thread.covered || row.created_at_ms + 1000 < thread.created) continue;
      const item = parseItem(row, review);
      if (item) review.prompt(thread, row.created_at_ms, messageText(item), {
        id: row.item_id, client: item.clientId, turn: row.turn_id, source: 'index',
      });
    }
    const patches = db.prepare(base + "WHERE thread_id=? AND item_type='fileChange'" + inPeriod);
    for (const thread of review.threads.values()) {
      if (thread.covered || thread.created >= review.end || (thread.updated && thread.updated < review.start)) continue;
      for (const row of patches.iterate(thread.id, review.start, review.end)) {
        const item = parseItem(row, review);
        if (row.created_at_ms + 1000 < thread.created || !isComplete(item?.status)) continue;
        review.patch(thread, row.created_at_ms, row.item_id, structuredChanges(item.changes));
      }
    }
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
