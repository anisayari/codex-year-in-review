import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { poster } from './format.mjs';

export function findBrowser(explicit) {
  if (explicit) {
    if (existsSync(explicit)) return resolve(explicit);
    throw new Error('The path passed to --browser does not exist.');
  }
  const candidates = [];
  if (process.platform === 'win32') {
    for (const root of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]) {
      if (!root) continue;
      candidates.push(join(root, 'Google/Chrome/Application/chrome.exe'), join(root, 'Microsoft/Edge/Application/msedge.exe'));
    }
  } else if (process.platform === 'darwin') {
    for (const app of ['Google Chrome', 'Chromium', 'Microsoft Edge', 'Brave Browser']) {
      candidates.push(`/Applications/${app}.app/Contents/MacOS/${app}`);
    }
  }
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(isAbsolute)) {
    for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'brave-browser', 'chrome.exe', 'msedge.exe']) {
      candidates.push(join(dir, name));
    }
  }
  const path = candidates.find(file => existsSync(file));
  if (!path) throw new Error('A Chromium browser is needed for PNG export. Pass --browser with the path to Chrome, Chromium or Edge.');
  return path;
}

export function checkOutput(output) {
  if (extname(output).toLowerCase() !== '.png') throw new Error('Choose an output path ending in .png.');
  if (existsSync(output)) throw new Error('The PNG already exists. Choose a new --output path.');
}

export function validatePng(png) {
  // A truncated capture can have the expected dimensions but no final IEND chunk.
  if (png.length < 40000 || !png.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ||
      png.readUInt32BE(16) !== 1122 || png.readUInt32BE(20) !== 2048 ||
      !png.subarray(-12).equals(Buffer.from('0000000049454e44ae426082', 'hex'))) {
    throw new Error('The browser produced an incomplete poster. Try a different --browser path.');
  }
}

export async function render(stats, output, browser) {
  checkOutput(output);
  const html = await poster(stats);
  const tempRoot = await realpath(tmpdir());
  const dir = await mkdtemp(join(tempRoot, 'codex-year-'));
  const document = join(dir, 'poster.html');
  const screenshot = join(dir, 'poster.png');
  try {
    await writeFile(document, html, { mode: 0o600 });
    const args = [
      '--headless=new', '--disable-background-networking', '--disable-extensions', '--no-first-run',
      '--disable-sync', '--disable-component-update', '--no-default-browser-check', '--hide-scrollbars',
      '--force-device-scale-factor=1', '--window-size=1122,2048', '--virtual-time-budget=1500',
      '--user-data-dir=' + join(dir, 'profile'), '--screenshot=' + screenshot, pathToFileURL(document).href,
    ];
    try {
      await promisify(execFile)(browser, args, { windowsHide: true, timeout: 60000 });
    } catch (error) {
      throw new Error('Headless PNG export failed (' + (error.code ?? 'browser error') + '). Try --browser with another Chromium executable.');
    }
    const png = await readFile(screenshot);
    validatePng(png);
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, png, { flag: 'wx', mode: 0o600 });
  } finally {
    if (dirname(dir) === tempRoot && basename(dir).startsWith('codex-year-')) {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }
}
