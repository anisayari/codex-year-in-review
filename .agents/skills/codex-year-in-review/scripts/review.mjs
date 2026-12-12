#!/usr/bin/env node
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { collect } from './history.mjs';
import { checkOutput, findBrowser, render } from './render.mjs';

async function main() {
  const { values } = parseArgs({options: {
    year: {type: 'string'},
    output: {type: 'string'},
    'codex-home': {type: 'string'},
    browser: {type: 'string'},
    help: {type: 'boolean', short: 'h'},
  }});
  if (values.help) {
    console.log(`node review.mjs [--year YYYY] [--output FILE.png] [--codex-home DIR] [--browser PATH]

Defaults to this calendar year, the current folder and CODEX_HOME or ~/.codex.
The PNG contains aggregate statistics and a pair of safe vocabulary words or time ranges.`);
    return;
  }
  for (const option of ['codex-home', 'browser', 'output']) {
    if (values[option] !== undefined && !values[option].trim()) {
      throw new Error('Provide a non-empty path for --' + option + '.');
    }
  }
  const now = new Date();
  const year = Number(values.year ?? now.getFullYear());
  if ((values.year !== undefined && !/^\d{4}$/.test(values.year)) || year < 2000 || year > now.getFullYear()) {
    throw new Error('Choose the current year or a past year using --year YYYY.');
  }
  const output = resolve(values.output || `codex-year-in-review-${year}.png`);
  checkOutput(output);
  const home = resolve(values['codex-home'] || process.env.CODEX_HOME || join(homedir(), '.codex'));
  const browser = findBrowser(values.browser);
  const {stats, warnings} = await collect(home, year, (i, n, phase) => {
    console.error(`Reading local ${phase === 'index' ? 'index' : 'sessions'} (${i}/${n})`);
  }, now.getTime());
  for (const warning of warnings) console.warn(warning);
  await render(stats, output, browser);
  const label = stats.prompts === 1 ? 'prompt' : 'prompts';
  console.log(`Verified ${stats.prompts} ${label} across 24 hourly bars.${stats.tokens ? '' : ' Token totals unavailable.'}`);
  console.log(output);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
