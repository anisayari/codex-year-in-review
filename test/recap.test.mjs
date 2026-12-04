import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';
import { collect } from '../.agents/skills/codex-year-in-review/scripts/history.mjs';
import { histogram, poster } from '../.agents/skills/codex-year-in-review/scripts/format.mjs';

const year = 2025;
const local = (day, hour = 12) => new Date(year, 0, day, hour).getTime();
const iso = stamp => new Date(stamp).toISOString();
const event = (stamp, payload) => ({ timestamp: iso(stamp), type: 'event_msg', payload });
const user = (when, message) => event(when, { type: 'user_message', message });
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
  async function log(file, records) {
    const path = join(home, file);
    await mkdir(dirname(path), {recursive:true});
    const bytes = Buffer.from(records.map(record => JSON.stringify(record)).join('\n'));
    await writeFile(path, file.endsWith('.zst') ? zstdCompressSync(bytes) : bytes);
  }
  return {home, log};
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
  const items = new DatabaseSync(join(home,'thread_history_1.sqlite'));
  items.exec('CREATE TABLE thread_items(thread_id TEXT, turn_id TEXT, item_id TEXT, created_at_ms INTEGER, item_type TEXT, item_json TEXT)');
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
