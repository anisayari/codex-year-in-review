import { readFile } from 'node:fs/promises';

const full = n => n.toLocaleString('en-US');
const pad = n => String(n).padStart(2, '0');
const plural = (n, singular) => singular + (n === 1 ? '' : 's');

function compact(n, decimals = 1) {
  const units = ['', 'K', 'M', 'B', 'T', 'Q'];
  let power = Math.min(units.length - 1, Math.floor(Math.log10(Math.max(n, 1)) / 3));
  if (!power) return full(n);
  const number = () => Number((n / 1000 ** power).toFixed(decimals));
  if (number() >= 1000 && power < units.length - 1) power++;
  return number() + units[power];
}

function countLabel(value, unit) {
  return full(value) + ' ' + plural(value, unit);
}

export function histogram(hours) {
  if (hours.length !== 24 || !hours.every(n => Number.isSafeInteger(n) && n >= 0)) {
    throw new Error('Expected 24 nonnegative hourly prompt counts.');
  }
  const max = Math.max(...hours);
  const rawStep = Math.max(1, max / 4);
  const scale = 10 ** Math.floor(Math.log10(rawStep));
  const step = [1, 2, 2.5, 5, 10].map(n => Math.ceil(n * scale)).find(n => n >= rawStep);
  const left = step >= 250 ? 74 : 56;
  const bottom = 245;
  const width = (1030 - left) / 24;
  const height = count => 224 * count / (4 * step);
  const chart = ['<svg viewBox="0 0 1032 297" role="img" aria-label="Prompts by local hour">'];
  for (let i = 0; i <= 4; i++) {
    const y = bottom - height(i * step);
    chart.push(`<path d="M${left} ${y}H1030" stroke="${i ? '#39403e' : '#a0a8a4'}"/>`);
    chart.push(`<text x="${left - 10}" y="${y + 7}" text-anchor="end">${compact(i * step)}</text>`);
  }
  for (const [hour, count] of hours.entries()) {
    const x = left + hour * width;
    const h = height(count);
    const color = count === max && count ? '#59f79a' : '#9faea6';
    chart.push(`<rect data-hour="${hour}" data-count="${count}" x="${x + 3}" y="${bottom - h}" width="${width - 6}" height="${h}" fill="${color}"/>`);
    chart.push(`<text x="${x + width / 2}" y="276" text-anchor="middle">${pad(hour)}</text>`);
  }
  return chart.join('') + '</svg>';
}

const asset = name => new URL('../assets/' + name, import.meta.url);

async function inline(name, mime) {
  return 'data:' + mime + ';base64,' + await readFile(asset(name), 'base64');
}

function zoneLabel(zone) {
  if (zone === 'UTC' || zone === 'local time') return zone;
  if (zone.startsWith('Etc/')) return zone.slice(4);
  return zone.split('/').at(-1).replaceAll('_', ' ') + ' time';
}

function escapeText(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

export async function poster(stats) {
  const {hours, peak, prompts, signature, tokens, added, removed} = stats;
  if (hours.reduce((n, count) => n + count, 0) !== prompts || hours[peak] !== Math.max(...hours)) {
    throw new Error('The activity chart disagrees with the prompt count or peak hour.');
  }
  const [template, sans, mono, machine, clock] = await Promise.all([
    readFile(asset('poster.html'), 'utf8'),
    inline('dm-sans.woff2', 'font/woff2'), inline('space-mono.woff2', 'font/woff2'),
    inline('terminal.png', 'image/png'), inline('clock.png', 'image/png'),
  ]);
  const end = stats.through.toLocaleDateString('en-US', {month:'short', day:'numeric', year:'numeric'});
  const display = pad(peak) + ':00';
  const unit = signature.unit === 'prompts' ? 'prompt' : 'time';
  const [[first, a], [second, b]] = signature.items;
  const share = (stats.share * 100).toFixed(1);
  const values = {
    sans, mono, machine, clock,
    date: 'Jan 1 – ' + end,
    intro: tokens ? 'This year, you ate' : 'This year, you sent',
    amount: compact(tokens || prompts),
    unit: tokens ? plural(tokens, 'token') : plural(prompts, 'prompt'),
    usage: tokens ? 'Includes cached input and logged agent runs.' : 'Token counts unavailable in local history.',
    projects: stats.projects == null ? '—' : full(stats.projects),
    projectLabel: stats.projectLabel,
    prompts: full(prompts), promptLabel: plural(prompts, 'prompt'),
    days: full(stats.days), dayLabel: 'active ' + plural(stats.days, 'day'),
    streak: countLabel(stats.streak, 'day'),
    codeHidden: added + removed ? '' : 'hidden',
    missingHidden: added + removed ? 'hidden' : '',
    meterHidden: added ? '' : 'hidden',
    added: compact(added, added >= 1e6 ? 2 : 1),
    removed: compact(removed, removed >= 1e6 ? 2 : 1),
    language: stats.topLanguage ?? '',
    shareLabel: added ? share + '% of added lines' : 'No additions in the recorded patches.',
    share, title: signature.title,
    first, firstCount: countLabel(a, unit),
    second, secondCount: countLabel(b, unit),
    peak: peak === 0 ? 'Midnight.' : peak === 12 ? 'Noon.' : display,
    peakLabel: `${countLabel(hours[peak], 'prompt')} from ${display} to ${pad((peak + 1) % 24)}:00.`,
    zone: zoneLabel(stats.timeZone),
  };
  const markup = {
    clockDigits: [...display].map(char => char === ':' ? '<i>:</i>' : `<span>${char}</span>`).join(''),
    histogram: histogram(hours),
  };
  return template.replace(/\{\{(\w+)\}\}/g, (_, key) => {
    if (Object.hasOwn(markup, key)) return markup[key];
    if (!Object.hasOwn(values, key)) throw new Error('Unknown poster field ' + key);
    return escapeText(values[key]);
  });
}
