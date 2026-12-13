import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';
import { countWords } from '../.agents/skills/codex-year-in-review/scripts/language.mjs';
import { collect } from '../.agents/skills/codex-year-in-review/scripts/history.mjs';
import { Review } from '../.agents/skills/codex-year-in-review/scripts/metrics.mjs';
import { histogram, poster } from '../.agents/skills/codex-year-in-review/scripts/format.mjs';

const year = 2025;
const local = (day, hour = 12) => new Date(year, 0, day, hour).getTime();
const iso = stamp => new Date(stamp).toISOString();
const event = (stamp, payload) => ({ timestamp: iso(stamp), type: 'event_msg', payload });
const user = (when, message) => event(when, { type: 'user_message', message });
const turn = (when, turn_id, started_at_ms = when, turn_trigger = 'composer') =>
  event(when, {type:'task_started', turn_id, started_at_ms, turn_attribution:{turn_trigger}});
const counter = (when, total, last) => event(when, {
  type: 'token_count',
  info: {total_token_usage: {total_tokens: total}, last_token_usage: {total_tokens: last}},
});
const response = (when, id, amount) => ({
  type: 'token_usage_record', timestamp: iso(when),
  payload: {response_id: id, usage: {input_tokens: amount - 2, cached_input_tokens: 4, output_tokens: 2, reasoning_output_tokens: 1}},
});
const meta = (id, when, details = {}) => ({
  type: 'session_meta', timestamp: iso(when), payload: {id, source: 'cli', cwd: '/private/workspace', ...details},
});

async function fixture(t) {
  const parent = await realpath(tmpdir());
  const home = await mkdtemp(join(parent, 'review-fixture-'));
  t.after(async () => {
    assert.equal(dirname(home), parent);
    assert.ok(basename(home).startsWith('review-fixture-'));
    await rm(home, {recursive: true, force: true});
  });
  async function log(file, records, tail = '') {
    const path = join(home, file);
    await mkdir(dirname(path), {recursive:true});
    const bytes = Buffer.from(records.map(record => JSON.stringify(record)).join('\n') + tail);
    await writeFile(path, file.endsWith('.zst') ? zstdCompressSync(bytes) : bytes);
  }
  return {home, log};
}

function indexThreads(home, rows) {
  const db = new DatabaseSync(join(home, 'state_5.sqlite'));
  db.exec('CREATE TABLE threads(id TEXT, created_at_ms INTEGER, updated_at_ms INTEGER, tokens_used INTEGER, source TEXT)');
  const add = db.prepare('INSERT INTO threads VALUES(?,?,?,?,?)');
  for (const row of rows) add.run(...row);
  db.close();
}

function itemIndex(home) {
  const db = new DatabaseSync(join(home, 'thread_history_1.sqlite'));
  db.exec('CREATE TABLE thread_items(thread_id TEXT, turn_id TEXT, item_id TEXT, created_at_ms INTEGER, item_type TEXT, item_json TEXT)');
  return db;
}

test('reconciles archives, CLI history, agents and counter resets without exposing messages', async t => {
  const {home, log} = await fixture(t);
  const a = local(1, 23);
  const b = local(2, 0);
  const text = 'fix teh typo, teh and the. Contact someone@example.invalid in PrivateProject.';
  const records = [
    meta('chat', a), user(a, text),
    event(a + 5, {type: 'item_completed', item: {type: 'UserMessage', id: 'm1', content: [{type: 'text', text}]}}),
    counter(a + 10, 100, 100), counter(a + 20, 100, 100),
    counter(a + 30, 106, 6), counter(a + 40, 4, 4),
    user(b, 'continue'),
    event(b + 5, {type: 'task_started', turn_attribution: {turn_trigger: 'automation_heartbeat_scheduled'}}),
    user(b + 7, 'automatic reminder'),
  ];
  await log('sessions/2025/01/rollout-one.jsonl', records);
  await log('archived_sessions/rollout-copy.jsonl.zst', records);
  await log('sessions/rollout-two.jsonl.zst', [
    meta('agent', a, {source: {subagent: {}}, parent_thread_id: 'chat'}),
    user(a, 'A child task'), response(a + 1, 'unique', 20), response(a + 2, 'unique', 20),
    counter(a + 3, 500, 20),
  ]);
  await log('history.jsonl', [{session_id:'chat', ts:Math.floor(a / 1000), text}]);
  await log('imported-from-mac/history.jsonl', [{session_id:'other', ts:local(4, 23) / 1000, text:'continue'}]);
  const {stats, warnings} = await collect(home, year);
  assert.deepEqual(warnings, []);
  assert.equal(stats.tokens, 130);
  assert.equal(stats.prompts, 3);
  assert.equal(stats.peak, 23);
  assert.equal(stats.hours[0], 1);
  assert.equal(stats.days, 3);
  assert.equal(stats.streak, 2);
  assert.equal(stats.projects, 1);
  assert.equal(stats.projectLabel, 'workspaces used');
  assert.deepEqual(stats.signature.items, [['teh',2],['the',1]]);
  const html = await poster(stats);
  assert.doesNotMatch(html, /PrivateProject|example\.invalid|private\/workspace|\{\{[a-zA-Z]+\}\}/);
  assert.match(html, /from 23:00 to 00:00/);
  const counts = [...html.matchAll(/data-count="(\d+)"/g)].map(match => Number(match[1]));
  assert.deepEqual(counts, stats.hours);
  assert.equal(counts.reduce((sum,n) => sum + n, 0), stats.prompts);
  assert.match(html, /<\/figure>\s*<\/main>/);
});

test('counts successful patches once and ignores generated code and failed writes', async t => {
  const {home, log} = await fixture(t);
  const day = local(3);
  await log('sessions/rollout-patches.jsonl', [
    meta('edits',day), user(day, 'please apply changes'),
    event(day, {type:'task_started',turn_id:'t'}),
    {timestamp:iso(day), type:'response_item', payload: {
      type:'custom_tool_call',name:'apply_patch',call_id:'older',
      input:'*** Begin Patch\n*** Add File: hello.py\n+one\n+two\n*** End Patch',
    }},
    {timestamp:iso(day+10), type:'response_item', payload: {
      type:'custom_tool_call_output',call_id:'older',output:'Success. Updated the following files',
    }},
    event(day+20, {type:'item_completed',item: {type:'FileChange',id:'change',status:'completed',changes:[
      {path:'hello.py',kind:{type:'add'},diff:'one\ntwo\n'},
      {path:'vendor/readme.js',kind:{type:'add'},diff:'ignored'},
    ]}}),
    event(day+22, {type:'patch_apply_end',success:false,changes:{'bad.py':{type:'add',content:'failed'}}}),
    event(day+30, {type:'patch_apply_end',call_id:'second',success:true,changes:{
      'dir/style.css':{type:'update', unified_diff:'--- old\n+++ new\n@@ -1 +1 @@\n-old\n+new\n'},
      'src/client.generated.ts':{type:'add',content:'ignored'},
    }}),
  ]);
  const {stats} = await collect(home,year);
  assert.equal(stats.added, 3);
  assert.equal(stats.removed, 1);
  assert.equal(stats.topLanguage, 'Python');
  assert.equal(stats.share, 2/3);
  assert.equal(stats.tokens, 0);
  assert.match(await poster(stats), /Token counts unavailable/);
});

test('uses local calendar boundaries, mixed event formats and the read-only SQLite indexes', async t => {
  const {home, log} = await fixture(t);
  const a = local(1,0);
  const b = local(2);
  const state = new DatabaseSync(join(home,'state_5.sqlite'));
  state.exec('CREATE TABLE threads(id TEXT, tokens_used INTEGER, created_at INTEGER, updated_at INTEGER, source TEXT)');
  const add = state.prepare('INSERT INTO threads VALUES(?,?,?,?,?)');
  add.run('spans', 2400, (a-3600000)/1000, b/1000, 'cli');
  add.run('missing', 410, a/1000, b/1000, 'cli');
  state.exec('CREATE TABLE projects(id TEXT, created_at_ms INTEGER)');
  for (const [id,ms] of [['old',a-1],['new',a],['later',b]]) {
    state.prepare('INSERT INTO projects VALUES(?,?)').run(id,ms);
  }
  state.close();
  const items = itemIndex(home);
  const put = items.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?,?)');
  put.run('missing','turn','m',b,'userMessage',JSON.stringify({content:[{type:'text',text:'Write the example'}]}));
  put.run('missing','turn','f',b,'fileChange',JSON.stringify({status:'completed',changes:[{path:'demo.ts',kind:{type:'add'},diff:'x'}]}));
  items.close();
  await log('sessions/rollout-spans.jsonl', [
    meta('spans', a-3600000), user(a-1,'outside the year'), counter(a-1,2000,2000),
    user(a,'inside the year'), counter(a,2040,40), response(b,'second',10), counter(b+5,2050,10),
    user(new Date(year+1,0,1).getTime(),'next year'),
  ]);
  const {stats} = await collect(home,year);
  assert.equal(stats.prompts, 2);
  assert.equal(stats.projects, 2);
  assert.equal(stats.projectLabel, 'projects registered');
  assert.equal(stats.tokens, 460);
  assert.equal(stats.added, 1);
  assert.equal(stats.peak, 0);
  assert.equal(stats.streak, 2);
});

test('requires a personal history and a complete 24-hour chart', async t => {
  const {home} = await fixture(t);
  await assert.rejects(collect(home, year), /No personal prompts/);
  assert.throws(() => histogram([10, 20]), /24 nonnegative/);
});

test('excludes inherited counters and copied actions but keeps actual work by agents', async t => {
  const {home, log} = await fixture(t);
  const day = local(12);
  const item = id => ({
    type: 'patch_apply_end', success: true, call_id: id,
    changes: {'index.ts': {type: 'add', content: 'first\nsecond\n'}},
  });
  await log('sessions/parent.jsonl', [
    meta('parent', day), user(day, 'Please check the output'), counter(day + 1, 200, 200),
    event(day + 2, item('call_original')),
  ]);
  await log('archived_sessions/child.jsonl', [
    meta('child', day + 3, {parent_thread_id:'parent', source:{subagent:{}}}),
    user(day + 4, 'Automated task'), counter(day + 5, 210, 10), counter(day + 6, 230, 20),
    event(day + 7, item('call_original')), event(day + 8, item('call_child')),
  ]);
  const {stats} = await collect(home, year);
  assert.equal(stats.prompts, 1);
  assert.equal(stats.tokens, 230);
  assert.equal(stats.added, 4);
});

function rotation() {
  const id = '11111111-2222-4333-8444-555555555555';
  const segment = '11111111-2222-4333-8444-666666666666';
  const first = local(7, 23);
  const next = local(8);
  return {
    id, segment, first, next,
    original: 'archived_sessions/rollout-2025-01-07-' + id + '.jsonl.zst',
    name: 'rollout-2025-01-08-' + id + '_' + segment + '.jsonl',
    resume: meta(id, next, {history_base: {thread_id: id}}),
  };
}

test('joins rotated archives with a later state timestamp and segment IDs in the index and CLI', async t => {
  const {home, log} = await fixture(t);
  const {id, segment, first, next, original, name, resume} = rotation();
  indexThreads(home, [[id, next, next + 100, 0, 'cli']]);
  await log(original, [
    meta(id, first), user(first, 'first request'), counter(first + 1, 31, 31),
  ]);
  const continuation = [
    resume,
    user(next, 'second request'), counter(next + 1, 42, 11), response(next + 2, 'new', 14),
    event(next + 3, {type:'task_started', turn_attribution:{turn_trigger:'automation_heartbeat_scheduled'}}),
    user(next + 3, 'weekly summary'),
  ];
  await log('sessions/' + name, continuation);
  await log('archived_sessions/' + name + '.zst', continuation);
  const db = itemIndex(home);
  db.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?,?)')
    .run(segment, 'auto', 'm', next + 3, 'userMessage', JSON.stringify({text:'weekly summary'}));
  db.close();
  await log('history.jsonl', [{session_id:segment, ts:next / 1000, text:'second request'}]);
  const {stats} = await collect(home, year);
  assert.equal(stats.prompts, 2);
  assert.equal(stats.hours[23], 1);
  assert.equal(stats.streak, 2);
  assert.equal(stats.tokens, 31 + 11 + 14);
});

test('skips inherited subagent totals when only a serialized source survives in state', async t => {
  const {home, log} = await fixture(t);
  const when = local(8);
  await log('sessions/parent.jsonl', [meta('parent', when), user(when, 'hello'), counter(when, 24, 24)]);
  const source = JSON.stringify({subagent:{thread_spawn:{parent_thread_id:'parent'}}});
  indexThreads(home, [['child', when, when + 100, 98, source]]);
  const {stats, warnings} = await collect(home, year);
  assert.equal(stats.tokens, 24);
  assert.ok(warnings.length);
});

test('a response shared by threads cannot be counted again through either state counter', async t => {
  const {home, log} = await fixture(t);
  const when = local(12);
  const ids = ['original', 'resumed'];
  indexThreads(home, ids.map(id => [id, when, when + 100, 500, 'cli']));
  for (const id of ids) {
    await log('sessions/' + id + '.jsonl', [
      meta(id, when), user(when, 'request ' + id), response(when + 1, 'shared', 35),
      response(when + 2, id, 11),
    ]);
  }
  const {stats} = await collect(home, year);
  assert.equal(stats.tokens, 35 + 11 + 11);
});

test('skips copied turns with new item timestamps while recovering genuine indexed activity', async t => {
  const {home, log} = await fixture(t);
  const original = local(9, 23);
  const resumed = local(10, 23);
  indexThreads(home, [['copy', resumed, resumed + 600000, 900, 'cli']]);
  const db = itemIndex(home);
  db.exec('CREATE TABLE thread_turns(thread_id TEXT, turn_id TEXT, started_at INTEGER)');
  const begin = db.prepare('INSERT INTO thread_turns VALUES(?,?,?)');
  begin.run('copy', 'old', original / 1000);
  begin.run('copy', 'new', resumed / 1000);
  begin.run('worker', 'only-turn', resumed / 1000);
  const put = db.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?,?)');
  put.run('copy', 'old', 'a', resumed + 2100, 'userMessage', JSON.stringify({text:'copied message'}));
  put.run('copy', 'old', 'b', resumed + 2200, 'fileChange', JSON.stringify({
    status:'completed', changes:[{path:'copy.py',kind:{type:'add'},diff:'copy'}],
  }));
  put.run('copy', 'new', 'c', resumed + 130000, 'userMessage', JSON.stringify({text:'continue'}));
  put.run('worker', 'only-turn', 'd', resumed + 3000, 'fileChange', JSON.stringify({
    status:'completed', changes:[{path:'new.rs',kind:{type:'add'},diff:'first\nsecond\n'}],
  }));
  db.close();
  await log('history.jsonl', [
    {session_id:'original', ts:original / 1000, text:'copied message'},
    {session_id:'copy', ts:resumed / 1000, text:'continue'},
    {session_id:'copy', ts:resumed / 1000 + 1, text:'continue'},
  ]);
  const {stats} = await collect(home, year);
  assert.equal(stats.prompts, 3);
  assert.equal(stats.added, 2);
  assert.equal(stats.topLanguage, 'Rust');
  assert.equal(stats.tokens, 0);
});

test('ignores replayed rollout messages, patches and usage until the first new turn', async t => {
  const {home, log} = await fixture(t);
  const when = local(11);
  await log('sessions/fork.jsonl', [
    meta('fork', when),
    event(when, {type:'task_started', turn_id:'old', started_at_ms:when - 60000}),
    user(when + 1, 'old request'), response(when + 2, 'old-response', 75),
    event(when + 3, {type:'patch_apply_end', success:true, changes:{'old.py':{type:'add',content:'x'}}}),
    event(when + 4, {type:'task_started', turn_id:'fresh', started_at_ms:when + 4}),
    user(when + 5, 'fresh request'), response(when + 6, 'fresh-response', 19),
  ]);
  const {stats} = await collect(home, year);
  assert.equal(stats.prompts, 1);
  assert.equal(stats.added, 0);
  assert.equal(stats.tokens, 19);
});

test('counts a delayed CLI submission at its send time without losing a repeated request', async t => {
  const {home, log} = await fixture(t);
  const midnight = local(9, 0);
  const sent = midnight - 5000;
  await log('sessions/late.jsonl', [
    meta('chat', midnight - 90000),
    event(sent, {type:'task_started', turn_id:'start', started_at:sent / 1000}),
    user(midnight + 40000, 'review this'),
  ]);
  const entries = [sent, sent + 1000].map(time => ({session_id:'chat', ts:time / 1000, text:'review this'}));
  await log('history.jsonl', entries);
  await log('imported-from-mac/history.jsonl', entries);
  const {stats} = await collect(home, year);
  assert.equal(stats.prompts, 2);
  assert.equal(stats.days, 1);
  assert.equal(stats.hours[23], 2);
  assert.equal(stats.hours[0], 0);
});

test('carries the raw counter across segments, including identical snapshots and genuine resets', async t => {
  const {id, first, next, original, name, resume} = rotation();
  for (const [label, readings, expected] of [
    ['same snapshot before the new turn', [[31, 31], [42, 11]], 42],
    ['missing intermediate snapshot', [[51, 11]], 51],
    ['smaller fresh counter', [[6, 6], [14, 8]], 45],
    ['larger fresh counter', [[50, 50]], 81],
  ]) {
    const {home, log} = await fixture(t);
    await log(original, [meta(id, first), user(first, 'first request'), counter(first + 1, 31, 31)]);
    const records = [resume, ...readings.map(([total, last], i) => counter(next + i, total, last))];
    await log('sessions/' + name, records);
    await log('archived_sessions/' + name + '.zst', records);
    assert.equal((await collect(home, year)).stats.tokens, expected, label);
  }
});

test('a named response at a rotation boundary can describe the final legacy snapshot', async t => {
  const {home, log} = await fixture(t);
  const {id, first, next, original, name, resume} = rotation();
  await log(original, [meta(id, first), user(first, 'first request'), counter(first + 1, 31, 31)]);
  const old = response(next, 'prior', 31);
  old.payload.thread_token_usage = {total_tokens:31};
  await log('sessions/' + name, [resume, old, response(next + 1, 'fresh', 11)]);
  assert.equal((await collect(home, year)).stats.tokens, 42);
});

test('the carried counter stays independent of the subtotal for the requested year', async t => {
  const {home, log} = await fixture(t);
  const {id, next, name, resume} = rotation();
  const jan = local(1, 0);
  await log('archived_sessions/rollout-2024-12-31-' + id + '.jsonl.zst', [
    meta(id, jan - 10000), counter(jan - 5000, 800, 800),
    user(jan, 'first request'), counter(jan + 1, 830, 30),
  ]);
  await log('sessions/' + name, [resume, counter(next, 830, 30), counter(next + 1, 841, 11)]);
  assert.equal((await collect(home, year)).stats.tokens, 41);
});

test('SQLite recovery keeps the known trigger of an automated turn in a readable segment', async t => {
  const {home, log} = await fixture(t);
  const {id, first, next, original, name, resume} = rotation();
  await log(original, [
    meta(id, first), turn(first, 'first'), user(first + 1, 'first request'),
    turn(first + 1000, 'auto', first + 1000, 'automation_heartbeat_scheduled'),
    user(first + 1001, 'weekly summary'),
  ]);
  await log('sessions/' + name, [resume, turn(next, 'second'), user(next + 1, 'second request')],
    '\n{"type":"event_msg","payload":{"type":"user_message"');
  const db = itemIndex(home);
  const put = db.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?,?)');
  put.run(id, 'auto', 'a', first + 1001, 'userMessage', JSON.stringify({text:'weekly summary'}));
  put.run(id, 'second', 'b', next + 2, 'fileChange', JSON.stringify({
    status:'completed', changes:[{path:'example.py',kind:{type:'add'},diff:'saved'}],
  }));
  db.close();
  const {stats, warnings} = await collect(home, year);
  assert.ok(warnings.some(w => w.includes('incomplete')));
  assert.equal(stats.prompts, 2);
  assert.equal(stats.added, 1);
});

test('an in-year SQLite item wins over a stale last-update timestamp', async t => {
  const {home, log} = await fixture(t);
  const jan = local(1, 0);
  indexThreads(home, [['stale', jan - 300000, jan - 60000, 50, 'cli']]);
  const db = itemIndex(home);
  const put = db.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?,?)');
  put.run('stale', 'fresh', 'a', jan + 1000, 'userMessage', JSON.stringify({text:'new request'}));
  put.run('stale', 'fresh', 'b', jan + 2000, 'fileChange', JSON.stringify({
    status:'completed', changes:[{path:'example.rs',kind:{type:'add'},diff:'new line'}],
  }));
  db.close();
  await log('history.jsonl', [{session_id:'other', ts:local(2) / 1000, text:'another request'}]);
  const {stats} = await collect(home, year);
  assert.equal(stats.prompts, 2);
  assert.equal(stats.added, 1);
  assert.equal(stats.tokens, 0);
});

test('a continuation with no original file can still recover older indexed items', async t => {
  const {home, log} = await fixture(t);
  const {id, segment, first, next, name, resume} = rotation();
  indexThreads(home, [[id, first, next + 1000, 0, 'cli']]);
  await log('sessions/' + name, [resume, turn(next, 'new'), user(next + 1, 'second request')]);
  const db = itemIndex(home);
  db.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?,?)')
    .run(segment, 'old', 'a', first + 1, 'userMessage', JSON.stringify({text:'first request'}));
  db.close();
  const {stats} = await collect(home, year);
  assert.equal(stats.prompts, 2);
  assert.equal(stats.days, 2);
});

test('a replayed turn cannot add the same unnumbered patch twice across a rotation', async t => {
  const {home, log} = await fixture(t);
  const {id, first, next, original, name, resume} = rotation();
  const edit = (when, content) => event(when, {
    type:'patch_apply_end', success:true, changes:{'file.py':{type:'add',content}},
  });
  await log(original, [
    meta(id, first), turn(first, 'old'), user(first + 1, 'first request'), edit(first + 2, 'a\nb\n'),
  ]);
  await log('sessions/' + name, [
    resume, turn(next, 'old', first), user(next + 1, 'first request'), edit(next + 2, 'a\nb\n'),
    // New work on a still-running turn and a repeated edit on another turn both count.
    edit(next + 3, 'c\nd\n'), turn(next + 10, 'new'), user(next + 11, 'again'), edit(next + 12, 'a\nb\n'),
  ]);
  const {stats} = await collect(home, year);
  assert.equal(stats.added, 6);
  assert.equal(stats.prompts, 2);
});

test('a rotation can reissue a historical turn under new IDs without replaying its work', async t => {
  const {home, log} = await fixture(t);
  const {id, first, next, original, name, resume} = rotation();
  const change = (when, call_id) => event(when, {
    type:'patch_apply_end', call_id, success:true, changes:{'file.py':{type:'add',content:'one\ntwo\n'}},
  });
  await log(original, [
    meta(id, first), turn(first, 'old'), user(first + 1, 'first request'),
    change(first + 2, 'call_first'), response(first + 3, 'original', 18),
  ]);
  const records = [
    resume, turn(next, 'copy', first), user(next + 1, 'first request'),
    change(next + 2, 'call_copy'), response(next + 3, 'reissued', 18),
    turn(next + 100, 'new'), user(next + 101, 'new request'), response(next + 102, 'fresh', 7),
  ];
  await log('sessions/' + name, records);
  await log('archived_sessions/' + name + '.zst', records);
  const {stats} = await collect(home, year);
  assert.equal(stats.prompts, 2);
  assert.equal(stats.added, 2);
  assert.equal(stats.tokens, 25);
});

test('a December CLI send saved in January affects only the sending year, including words and projects', async t => {
  const {home, log} = await fixture(t);
  const jan = local(1, 0);
  const sent = jan - 5000;
  const text = 'fix teh teh the';
  await log('sessions/late.jsonl', [
    meta('late', jan - 90000), turn(sent, 'first'), user(jan + 40000, text),
  ]);
  await log('sessions/new.jsonl', [meta('new', local(2), {cwd:'/second'}), user(local(2), 'new request')]);
  const history = [{session_id:'late', ts:sent / 1000, text}];
  await log('history.jsonl', history);
  await log('imported-from-mac/history.jsonl', history);
  const prior = (await collect(home, year - 1)).stats;
  const current = (await collect(home, year)).stats;
  assert.deepEqual([prior.prompts, current.prompts], [1, 1]);
  assert.equal(prior.hours[23], 1);
  assert.equal(prior.signature.title, 'Your signature typo');
  assert.equal(current.hours[0], 0);
  assert.equal(current.projects, 1);
  assert.equal(current.days, 1);
  assert.equal(current.signature.title, 'Day shift or night shift?');
});

test('SQLite-only delayed sends pair in chronological order across imported histories', async t => {
  const {home, log} = await fixture(t);
  const jan = local(1, 0);
  const db = itemIndex(home);
  db.exec('CREATE TABLE thread_turns(thread_id TEXT, turn_id TEXT, started_at_ms INTEGER)');
  const begin = db.prepare('INSERT INTO thread_turns VALUES(?,?,?)');
  const put = db.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?,?)');
  for (const [id, start, saved] of [['old', jan - 10000, jan + 60000], ['new', jan + 62000, jan + 63000]]) {
    begin.run('late', id, start);
    put.run('late', id, id, saved, 'userMessage', JSON.stringify({text:'continue'}));
  }
  db.close();
  const cli = when => ({session_id:'late', ts:when / 1000, text:'continue'});
  await log('history.jsonl', [cli(jan + 62000)]);
  await log('imported-from-mac/history.jsonl', [cli(jan - 10000), cli(jan + 62000)]);
  const {stats} = await collect(home, year);
  assert.equal(stats.prompts, 1);
  assert.equal(stats.hours[0], 1);
});

test('large pasted tokens and addresses cannot skew the public vocabulary', () => {
  const counts = new Map();
  countWords(counts, 'fix ' + 'A'.repeat(200000) + ' @merci test@example.invalid @review/run continue');
  assert.deepEqual([...counts], [['fix', 1], ['continue', 1]]);
});

test('repeated prompts preserve one-to-one send matching and strict clock boundaries', () => {
  const review = new Review(year);
  const thread = review.thread('repeated');
  const base = local(3, 0);
  const items = [];
  const sends = new Set();
  for (let n = 0; n < 128; n++) {
    // Import out of order. Adjacent turns overlap and may finish in reverse.
    const time = base + (n * 53 % 128) * 60000;
    for (const [offset, source] of [[0,'event'], [100,'event'], [100,'event'],
      [5599,'index'], [5600,'index'], [-5500,'index'], [-5499,'message']]) {
      const item = {time: time + offset, started: time - (n % 3) * 60000, source};
      review.prompt(thread, item.time, 'continue', item);
      if (!items.some(old => old.time === item.time ||
        (old.source !== source && Math.abs(old.time - item.time) < 5500))) items.push(item);
    }
    for (const stamp of [time + 5500, time - 5500, time - 30000]) {
      review.prompt(thread, stamp, 'continue', {source:'history'});
      sends.add(stamp);
    }
  }

  // Small direct reference matching sends chronologically.
  items.sort((a, b) => a.time - b.time);
  for (const stamp of [...sends].sort((a, b) => a - b)) {
    const i = items.findIndex(item => stamp >= item.started - 5500 && stamp < item.time + 5500);
    if (i !== -1) items.splice(i, 1);
  }
  const expected = Array(24).fill(0);
  for (const time of [...sends, ...items.map(item => item.time)]) expected[new Date(time).getHours()]++;
  assert.deepEqual(review.finish().hours, expected);
});
