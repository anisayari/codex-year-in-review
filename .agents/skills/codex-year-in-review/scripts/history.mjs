import { createReadStream } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createZstdDecompress } from 'node:zlib';
import { isComplete, messageText, readMissingItems, readState, workspace } from './indexes.mjs';
import { digest, Review, timestamp, usage } from './metrics.mjs';
import { patchChanges, structuredChanges } from './changes.mjs';

const UUID = /[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/i;
const MAX_RECORD = 16 * 1024 * 1024;
const incomplete = 'Some records were unreadable or incomplete. The poster uses the readable records.';

async function filesIn(dir, review) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code !== 'ENOENT') review.warnings.add('Part of the session archive was inaccessible.');
    return [];
  }
  const files = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await filesIn(path, review));
    if (entry.isFile() && /\.jsonl(?:\.zst|\.gz)?$/.test(entry.name)) files.push(path);
  }
  return files;
}

// Work in bounded chunks. Large embedded screenshots and tool output never need JSON decoding.
async function readLines(path, review, visit, pending) {
  const streams = [createReadStream(path, { highWaterMark: 256 * 1024 })];
  if (path.endsWith('.zst')) streams.push(createZstdDecompress({ chunkSize: 256 * 1024 }));
  if (path.endsWith('.gz')) streams.push(createGunzip());
  let fragments = [];
  let length = 0;
  let complete = true;
  function line(bytes) {
    if (!bytes.length) return;
    if (pending) {
      const prefix = bytes.toString('utf8', 0, Math.min(650, bytes.length));
      if (!pending.size && /"type"\s*:\s*"(?:custom_tool|function)_call_output"/.test(prefix)) return;
      if (!/session_meta|token_usage_record|token_count|task_started|user_message|UserMessage|FileChange|patch_apply_end|apply_patch|custom_tool_call_output|function_call_output|"role"\s*:\s*"user"/.test(prefix)) return;
    }
    let event;
    try {
      event = JSON.parse(bytes.toString('utf8'));
    } catch {
      review.warnings.add(incomplete);
      complete = false;
      return;
    }
    if (event && typeof event === 'object') visit(event);
  }
  function consume(chunk) {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end < 0 ? chunk.length : end);
      length += part.length;
      if (length <= MAX_RECORD) {
        if (end < 0 || fragments.length) fragments.push(part);
        if (end >= 0) line(fragments.length ? Buffer.concat(fragments, length) : part);
      } else if (!pending || /UserMessage|FileChange|patch_apply_end|user_message/.test(fragments[0]?.toString('utf8', 0, 400))) {
        review.warnings.add(incomplete);
        complete = false;
      }
      if (end < 0) break;
      fragments = [];
      length = 0;
      start = end + 1;
    }
  }
  const sink = new Writable({
    write(chunk, encoding, done) {
      try { consume(chunk); done(); } catch (error) { done(error); }
    },
  });
  try {
    await pipeline(...streams, sink);
    if (length && length <= MAX_RECORD) line(Buffer.concat(fragments, length));
  } catch (error) {
    if (!error.code || error.code.startsWith('ERR_INVALID')) throw error;
    review.warnings.add(incomplete);
    complete = false;
  }
  return complete;
}

function patchInput(payload) {
  if (typeof payload.input === 'string') return payload.input;
  if (!payload.arguments) return '';
  try {
    const args = JSON.parse(payload.arguments);
    if (typeof args === 'string') return args;
    return args?.patch ?? args?.input ?? '';
  } catch {
    return '';
  }
}

function patchSucceeded(output) {
  if (typeof output !== 'string') return false;
  if (/failed to apply|patch rejected|verification failed/i.test(output)) return false;
  return /Success\. Updated the following files|^Exit code: 0\b|"exit_code"\s*:\s*0\b/m.test(output);
}

async function scanSession(file, review) {
  const fileId = basename(file).match(UUID)?.[0] ?? digest(file);
  let thread = review.thread(fileId);
  let turn;
  let trigger;
  let previous;
  let legacyTotal = 0;
  let hasMessages = false;
  let copiedBefore = thread.created - 1000;
  const rawMessages = [];
  const pending = new Map();
  const fallback = new Map();
  const structured = new Set();
  const structuredTurns = new Set();

  function counter(info, time) {
    if (!info) return;
    const total = usage(info.total_token_usage);
    const last = usage(info.last_token_usage);
    let delta = last;
    if (total) {
      if (previous === undefined) {
        // A fork can start with the parent's entire context in its first counter.
        const priorUsage = thread.inherited || (thread.created && thread.created < review.start);
        delta = priorUsage ? last : total;
      } else {
        delta = total >= previous ? total - previous : last || total;
      }
      previous = total;
    }
    if (review.contains(time) && time >= copiedBefore) legacyTotal += delta;
  }

  function record(event) {
    const data = event.payload;
    if (!data || typeof data !== 'object') return;
    if (event.type === 'session_meta') {
      const id = data.id ?? data.session_id ?? fileId;
      if (id !== fileId && UUID.test(basename(file))) return;
      thread = review.thread(id);
      thread.workspace ??= workspace(data.cwd);
      thread.source ??= data.source;
      thread.thread_source ??= data.thread_source;
      thread.originator ??= data.originator;
      thread.created ||= timestamp(data.timestamp ?? event.timestamp);
      thread.inherited ||= Boolean(data.forked_from_id || data.parent_thread_id || data.source?.subagent);
      copiedBefore = thread.inherited ? thread.created : thread.created - 1000;
      return;
    }
    const time = timestamp(event.timestamp ?? data.timestamp);
    if (!Number.isFinite(time) || (data.thread_id && data.thread_id !== thread.id)) return;
    if (event.type === 'event_msg' && data.type === 'task_started') {
      turn = data.turn_id;
      trigger = data.turn_attribution?.turn_trigger;
      return;
    }
    if (event.type === 'event_msg' && data.type === 'token_count') {
      counter(data.info, time);
      return;
    }
    if (!review.contains(time) || time < copiedBefore) return;
    if (event.type === 'token_usage_record') {
      const id = data.response_id || thread.id + '/' + time + '/' + usage(data.thread_token_usage);
      const amount = usage(data.usage);
      const cumulative = usage(data.thread_token_usage);
      if (!thread.hasResponseRecords && amount) {
        // Some archives change from cumulative events to per-response records midway.
        // A cumulative event may have arrived just before the same named response.
        const duplicate = cumulative && previous === cumulative ? amount : 0;
        thread.beforeResponses = Math.max(0, legacyTotal - duplicate);
        thread.ownCounter = cumulative === amount;
      }
      review.response(thread, id, amount);
      return;
    }

    const currentTurn = data.turn_id ?? turn;
    if (event.type === 'event_msg') {
      const item = data.type === 'item_completed' ? data.item : undefined;
      if (item?.type === 'UserMessage' || data.type === 'user_message') {
        hasMessages = true;
        rawMessages.length = 0;
        const text = item ? messageText(item) : data.message;
        review.prompt(thread, time, text, {
          id: item?.id, client: item?.client_id, trigger, turn: currentTurn, source: item ? 'userItem' : 'event',
        });
      }
      if (item?.type === 'FileChange' || data.type === 'patch_apply_end') {
        const id = item?.id ?? data.call_id;
        if (id) structured.add(id);
        if (currentTurn) structuredTurns.add(currentTurn);
        if (item ? isComplete(item.status) : data.success === true) {
          review.patch(thread, time, id, structuredChanges(item?.changes ?? data.changes));
        }
      }
      return;
    }

    if (event.type !== 'response_item') return;
    if (data.type === 'message' && data.role === 'user' && !hasMessages) {
      rawMessages.push({time, text: messageText(data), trigger, turn: currentTurn});
    }
    if (data.call_id && typeof data.name === 'string' && data.name.split('.').at(-1) === 'apply_patch') {
      const changes = patchChanges(patchInput(data));
      if (changes.length) pending.set(data.call_id, {changes, turn: currentTurn});
    }
    if (typeof data.type === 'string' && data.type.endsWith('_call_output') && pending.has(data.call_id)) {
      if (patchSucceeded(data.output)) fallback.set(data.call_id, {time, ...pending.get(data.call_id)});
      pending.delete(data.call_id);
    }
  }

  const complete = await readLines(file, review, record, pending);
  thread.covered ||= complete;
  thread.cumulative = Math.max(thread.cumulative, legacyTotal);
  if (!hasMessages) {
    for (const entry of rawMessages) review.prompt(thread, entry.time, entry.text, { ...entry, source: 'message' });
  }
  for (const [id, patch] of fallback) {
    if (!structured.has(id) && !structuredTurns.has(patch.turn)) review.patch(thread, patch.time, id, patch.changes);
  }
}

export async function collect(home, year, onProgress = () => {}, now = Date.now()) {
  const review = new Review(year, now);
  try {
    await readdir(home);
  } catch {
    throw new Error('Cannot read the local Codex profile. Run on the computer with your history or pass --codex-home DIR.');
  }
  readState(home, review);
  const files = [...await filesIn(join(home, 'sessions'), review), ...await filesIn(join(home, 'archived_sessions'), review)];
  for (const [i, file] of files.entries()) {
    if (files.length >= 100 && i % 100 === 0) onProgress(i, files.length);
    await scanSession(file, review);
  }
  readMissingItems(home, review);
  for (const subpath of ['history.jsonl', 'imported-from-mac/history.jsonl']) {
    const path = join(home, subpath);
    const stat = await lstat(path).catch(() => undefined);
    if (!stat?.isFile()) continue;
    await readLines(path, review, row => {
      const thread = review.thread(row.session_id ?? 'cli-history');
      review.prompt(thread, timestamp(row.ts ?? row.timestamp), row.text, {source: 'history'});
    });
  }
  return { stats: review.finish(), warnings: [...review.warnings] };
}
