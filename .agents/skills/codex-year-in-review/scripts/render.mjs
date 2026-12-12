import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { accessSync, constants, lstatSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { crc32 } from 'node:zlib';
import { poster } from './format.mjs';
import { capturePoster } from './pipe.mjs';

function isExecutable(file) {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

export function findBrowser(explicit) {
  if (explicit) {
    if (isExecutable(explicit)) return resolve(explicit);
    throw new Error('The path passed to --browser must be an executable file.');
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
  const path = candidates.find(isExecutable);
  if (!path) throw new Error('A Chromium browser is needed for PNG export. Pass --browser with the path to Chrome, Chromium or Edge.');
  return path;
}

export function checkOutput(output) {
  if (extname(output).toLowerCase() !== '.png') throw new Error('Choose an output path ending in .png.');
  if (lstatSync(output, { throwIfNoEntry: false })) throw new Error('The PNG already exists. Choose a new --output path.');
}

export function validatePng(png) {
  const fail = () => {
    throw new Error('The browser produced an incomplete poster. Try a different --browser path.');
  };
  if (png.length < 40000 || !png.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) fail();

  // A lost or corrupted section in the middle can leave both the dimensions
  // and final IEND intact. Walk only complete, checksummed chunks.
  let hasPixels = false;
  let offset = 8;
  while (offset + 12 <= png.length) {
    const size = png.readUInt32BE(offset);
    const end = offset + 8 + size;
    if (end + 4 > png.length ||
        crc32(png.subarray(offset + 4, end)) !== png.readUInt32BE(end)) fail();
    const kind = png.toString('latin1', offset + 4, offset + 8);
    if (offset === 8) {
      if (kind !== 'IHDR' || size !== 13 ||
          png.readUInt32BE(16) !== 1122 || png.readUInt32BE(20) !== 2048) fail();
    } else if (kind === 'IHDR') fail();
    if (kind === 'IDAT' && size) hasPixels = true;
    if (kind === 'IEND') {
      if (size || !hasPixels || end + 4 !== png.length) fail();
      return;
    }
    offset = end + 4;
  }
  fail();
}

export async function capturePng(browser, args, source, timeout = 60000) {
  const viaPipe = typeof source?.html === 'string';
  const hint = 'Try --browser with another Chromium executable.';
  // Chromium can handle SIGTERM by exiting with code 0 without writing a file.
  // Wait for it to leave the temporary profile before inspecting or removing it.
  const stdio = viaPipe ? ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] : 'ignore';
  const child = spawn(browser, args, { windowsHide: true, stdio });
  let forceStop, timedOut = false;
  function stop() {
    if (forceStop) return;
    if (child.kill('SIGTERM')) forceStop = setTimeout(() => child.kill('SIGKILL'), 2000);
  }
  const deadline = setTimeout(() => {
    timedOut = true;
    stop();
  }, timeout);
  const capture = viaPipe && capturePoster(child, source.html).catch(() => {
    // Protocol errors may contain private page contents. Only surface a local hint.
    stop();
  });
  let code, signal;
  try {
    [code, signal] = await once(child, 'close');
  } catch (error) {
    throw new Error(`Could not start the browser (${error.code ?? 'browser error'}). ${hint}`);
  } finally {
    clearTimeout(deadline);
    clearTimeout(forceStop);
  }
  if (timedOut) throw new Error(`Headless PNG export timed out after ${timeout / 1000} seconds. ${hint}`);
  const buffer = await capture;
  if (code !== 0 && !child.killed) throw new Error(`Headless PNG export failed (${signal ?? code}). ${hint}`);
  if (viaPipe && !buffer) throw new Error(`The browser could not capture the poster over its local pipe. ${hint}`);

  const png = viaPipe ? buffer : await readFile(source).catch(error => {
    if (error.code === 'ENOENT') throw new Error(`The browser exited without writing a PNG. ${hint}`);
    throw new Error(`Could not read the browser's PNG (${error.code ?? 'read error'}).`);
  });
  validatePng(png);
  return png;
}

export async function render(stats, output, browser) {
  checkOutput(output);
  const html = await poster(stats);
  const tempRoot = await realpath(tmpdir());
  const dir = await mkdtemp(join(tempRoot, 'codex-year-'));
  const document = join(dir, 'poster.html');
  const screenshot = join(dir, 'poster.png');
  try {
    const args = [
      '--headless=new', '--disable-background-networking', '--disable-extensions', '--no-first-run',
      '--disable-sync', '--disable-component-update', '--no-default-browser-check', '--hide-scrollbars',
      '--force-device-scale-factor=1', '--window-size=1122,2048', '--host-resolver-rules=MAP * ~NOTFOUND',
      '--user-data-dir=' + join(dir, 'profile'),
    ];
    // Some Linux builds hang in --screenshot even on a blank document.
    // Send the self-contained page directly over a private pipe, with no debugging port.
    const viaPipe = process.platform === 'linux';
    if (viaPipe) {
      args.push('--remote-debugging-pipe', '--no-startup-window');
    } else {
      await writeFile(document, html, { mode: 0o600 });
      args.push('--virtual-time-budget=1500', '--screenshot=' + screenshot, pathToFileURL(document).href);
    }
    const png = await capturePng(browser, args, viaPipe ? {html} : screenshot);
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, png, { flag: 'wx', mode: 0o600 });
  } finally {
    if (dirname(dir) === tempRoot && basename(dir).startsWith('codex-year-')) {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }
}
