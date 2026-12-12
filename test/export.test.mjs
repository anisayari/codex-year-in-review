import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { capturePng, findBrowser, validatePng } from '../.agents/skills/codex-year-in-review/scripts/render.mjs';

const cli = fileURLToPath(new URL('../.agents/skills/codex-year-in-review/scripts/review.mjs', import.meta.url));
const run = (home, output, ...options) => promisify(execFile)(process.execPath, [
  cli, '--year', '2025', '--codex-home', home, '--output', output, ...options,
], {windowsHide:true, timeout:90000});

async function temporaryDirectory(t) {
  const parent = await realpath(tmpdir());
  const dir = await mkdtemp(join(parent, 'recap-export-'));
  t.after(async () => {
    assert.equal(dirname(dir), parent);
    assert.ok(basename(dir).startsWith('recap-export-'));
    await rm(dir, {recursive:true, force:true});
  });
  return dir;
}

test('rejects incomplete or incorrectly sized browser captures', async () => {
  const png = await readFile(new URL('../preview.png', import.meta.url));
  assert.doesNotThrow(() => validatePng(png));
  assert.throws(() => validatePng(png.subarray(0, -12)), /incomplete poster/);
  const wrongSize = Buffer.from(png);
  wrongSize.writeUInt32BE(1024, 16);
  assert.throws(() => validatePng(wrongSize), /incomplete poster/);
  const corrupted = Buffer.from(png);
  corrupted[Math.floor(png.length / 2)] ^= 1;
  assert.throws(() => validatePng(corrupted), /incomplete poster/);
  const oversizedChunk = Buffer.from(png);
  oversizedChunk.writeUInt32BE(0xffffffff, 8);
  assert.throws(() => validatePng(oversizedChunk), /incomplete poster/);
  assert.throws(() => validatePng(Buffer.concat([png, png])), /incomplete poster/);
  png[0] = 0;
  assert.throws(() => validatePng(png), /incomplete poster/);
});

test('browser errors distinguish a missing capture, a failed launch and a nonzero exit', async t => {
  const dir = await temporaryDirectory(t);
  const png = join(dir, 'missing.png');
  await assert.rejects(capturePng(process.execPath, ['-e', 'process.exit(0)'], png), /without writing a PNG.*--browser/);
  await assert.rejects(capturePng(join(dir, 'missing-browser'), [], png), /Could not start the browser.*--browser/);
  await assert.rejects(capturePng(process.execPath, ['-e', 'process.exit(7)'], png), /export failed \(7\).*--browser/);
});

test('the browser deadline takes precedence over a clean SIGTERM exit or an existing capture', async t => {
  const dir = await temporaryDirectory(t);
  const png = join(dir, 'poster.png');
  await writeFile(png, await readFile(new URL('../preview.png', import.meta.url)));
  const browser = "process.on('SIGTERM', () => process.exit(0)); setTimeout(() => process.exit(0), 10000)";
  await assert.rejects(capturePng(process.execPath, ['-e', browser], png, 500), /timed out.*--browser/);
});

test('the CLI rejects existing or invalid destinations before opening history', async t => {
  const dir = await temporaryDirectory(t);
  const missing = join(dir, 'missing profile');
  const output = join(dir, 'existing.png');
  await writeFile(output, 'keep');
  await assert.rejects(run(missing, output), /PNG already exists/);
  await assert.rejects(run(missing, join(dir, 'bad.jpg')), /ending in .png/);
  const target = join(dir, 'fresh.png');
  for (const option of ['--codex-home=', '--output=', '--browser= ']) {
    await assert.rejects(run(missing, target, option), /non-empty path/);
  }
  await assert.rejects(run(missing, target, '--year=2.025e3'), /year YYYY/);
  assert.equal(await readFile(output, 'utf8'), 'keep');
});

test('the CLI renders a full-sized poster from a synthetic gzip archive', async t => {
  const dir = await temporaryDirectory(t);
  const home = join(dir, 'sample profile');
  const archive = join(home, 'archived_sessions');
  await mkdir(archive, {recursive:true});
  const timestamp = new Date(2025, 6, 3, 10).toISOString();
  const rows = [
    {timestamp, type:'session_meta', payload:{id:'sample', source:'cli'}},
    {timestamp, type:'event_msg', payload:{type:'user_message', message:'Please review the sample'}},
    {timestamp, type:'token_usage_record', payload:{response_id:'sample', usage:{total_tokens:120}}},
  ];
  await writeFile(join(archive, 'rollout.jsonl.gz'), gzipSync(rows.map(row => JSON.stringify(row)).join('\n')));
  const output = join(dir, 'output folder', 'poster.png');
  const {stdout} = await run(home, output);
  assert.match(stdout, /Verified 1 prompt across 24 hourly bars/);
  const png = await readFile(output);
  validatePng(png);
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1122, 2048]);
});

test('rejects directories and missing browser paths before accessing a profile', async t => {
  const dir = await temporaryDirectory(t);
  assert.throws(() => findBrowser(dir), /executable file/);
  assert.throws(() => findBrowser(join(dir, 'missing')), /executable file/);
  assert.equal(findBrowser(process.execPath), process.execPath);
});

test('the Linux capture pipe rejects a truncated reply without echoing private data', async t => {
  const dir = await temporaryDirectory(t);
  const source = {html: '<p>fictional sample</p>'};
  const failed = capturePng(join(dir, 'missing-browser'), [], source);
  await assert.rejects(failed, /Could not start the browser.*--browser/);
  const browser = `require('node:fs').writeSync(4, '{"id":1,"private":"fictional sample"\\0');
    setTimeout(() => process.exit(0), 10000)`;
  await assert.rejects(capturePng(process.execPath, ['-e', browser], source, 5000), error => {
    assert.match(error.message, /local pipe.*--browser/);
    assert.doesNotMatch(error.message, /fictional sample/);
    return true;
  });
});

test('the pipe deadline also stops an unresponsive browser', async () => {
  const browser = "process.on('SIGTERM', () => {}); setTimeout(() => process.exit(0), 10000)";
  await assert.rejects(capturePng(process.execPath, ['-e', browser], {html:'sample'}, 500), /timed out.*--browser/);
});
