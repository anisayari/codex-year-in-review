import { createHash } from 'node:crypto';
import { countWords, personalText, signature } from './language.mjs';

export const digest = value => createHash('sha256').update(value).digest('base64url').slice(0, 22);

export function timestamp(value) {
  if (typeof value === 'string' && !/^\d+$/.test(value)) return Date.parse(value);
  const number = Number(value);
  return number < 1e11 ? number * 1000 : number;
}

export function usage(usage) {
  if (!usage) return 0;
  // Cached input and reasoning are already included in the two parent counters.
  const value = Number(usage.total_tokens ?? (Number(usage.input_tokens || 0) + Number(usage.output_tokens || 0)));
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function calendarDay(date) {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000;
}

function longestStreak(days) {
  let previous;
  let length = 0;
  let longest = 0;
  for (const day of [...days].sort((a, b) => a - b)) {
    length = previous + 1 === day ? length + 1 : 1;
    longest = Math.max(longest, length);
    previous = day;
  }
  return longest;
}

function isPersonal(meta, trigger, client) {
  if (meta.source && typeof meta.source !== 'string') return false;
  if (/subagent|guardian|automation|^exec$/i.test(meta.source ?? '')) return false;
  if (/subagent|guardian|automation|simulator/i.test(meta.thread_source ?? '')) return false;
  if (/orchestrator|codex messenger/i.test(meta.originator ?? '')) return false;
  if (trigger === null && !client) return false;
  if (/^(exec|daemon_recovery|app_update_resume|automation.*|app_tool_create_thread|subagent.*|guardian_review)$/i.test(trigger)) return false;
  if (!client && /^(queue|goal|resume_interrupted_task|app_tool_send_message)$/i.test(trigger)) return false;
  if (meta.thread_source === 'agent_created_thread' && (!client || !/^(composer|user|queue|resume_interrupted_task|goal|app_tool_send_message)$/.test(trigger))) return false;
  return !/^[0-9a-f]{8}-[0-9a-f]{4}-[57][0-9a-f]{3}-/i.test(client ?? '');
}

export class Review {
  constructor(year, now = Date.now()) {
    this.year = year;
    this.start = new Date(year, 0, 1).getTime();
    this.end = Math.min(now, new Date(year + 1, 0, 1).getTime());
    this.threads = new Map();
    this.projects = null;
    this.workspaces = new Set();
    this.hours = Array(24).fill(0);
    this.days = new Set();
    this.words = new Map();
    this.responses = new Map();
    this.prompts = new Set();
    this.messageTimes = new Map();
    this.actions = new Set();
    this.codeByLanguage = new Map();
    this.warnings = new Set();
  }

  contains(time) {
    return time >= this.start && time < this.end;
  }

  thread(id) {
    if (!this.threads.has(id)) {
      this.threads.set(id, { id, created: 0, updated: 0, ledger: 0, direct: 0, cumulative: 0 });
    }
    return this.threads.get(id);
  }

  response(thread, id, amount) {
    if (!amount) return;
    thread.hasResponseRecords = true;
    if (this.responses.has(id)) {
      if (this.responses.get(id) !== thread) thread.repeatedResponse = true;
      return;
    }
    this.responses.set(id, thread);
    thread.direct += amount;
  }

  prompt(thread, time, text, { id, client, trigger, turn, source } = {}) {
    if (!this.contains(time) || !isPersonal(thread, trigger, client)) return;
    const message = personalText(text);
    if (!message) return;
    const hash = digest(message.replace(/\s+/g, ' '));
    const key = thread.id + '/' + hash;
    const identity = client ? client + '/' + hash : id && thread.id + '/' + id + '/' + hash;
    const event = turn && thread.id + '/' + turn + '/' + hash;
    if ((identity && this.prompts.has(identity)) || (event && this.prompts.has(event))) return;
    // A CLI history row has a coarse timestamp. Collapse matching copies across
    // sources, but preserve repeated short prompts sent in separate turns.
    const times = this.messageTimes.get(key) ?? [];
    if (times.some(old => old.time === time || (old.source !== source && Math.abs(time - old.time) < 5500))) return;
    if (identity) this.prompts.add(identity);
    if (event) this.prompts.add(event);
    times.push({ time, source });
    this.messageTimes.set(key, times);
    const date = new Date(time);
    this.hours[date.getHours()]++;
    this.days.add(calendarDay(date));
    if (thread.workspace) this.workspaces.add(thread.workspace);
    countWords(this.words, message);
  }

  patch(thread, time, id, changes) {
    if (!this.contains(time) || !changes.length) return;
    const stamp = thread.id + '/' + time + '/' + digest(JSON.stringify(changes));
    // Tool calls may be replayed into a fork. Older item numbers are local to a thread.
    const global = typeof id === 'string' && /^(?:call_|[0-9a-f]{8}-[0-9a-f]{4}-)/i.test(id);
    const identity = id && (global ? 'action/' + id : thread.id + '/action/' + id);
    if (this.actions.has(stamp) || (identity && this.actions.has(identity))) return;
    this.actions.add(stamp);
    if (identity) this.actions.add(identity);
    for (const {language, added, removed} of changes) {
      const current = this.codeByLanguage.get(language) ?? {added: 0, removed: 0};
      current.added += added;
      current.removed += removed;
      this.codeByLanguage.set(language, current);
    }
  }

  finish() {
    const prompts = this.hours.reduce((sum, n) => sum + n, 0);
    if (!prompts) {
      throw new Error('No personal prompts found for ' + this.year +
        '. Check the year, the local Codex profile and read access to session history.');
    }
    let tokens = 0;
    for (const t of this.threads.values()) {
      // Only a thread wholly inside the date window can contribute its lifetime counter.
      const whole = this.contains(t.created) && this.contains(t.updated) && t.updated >= t.created;
      const ledger = whole && (!t.inherited || t.ownCounter) && !t.repeatedResponse ? t.ledger : 0;
      const measured = t.hasResponseRecords ? t.direct + (t.beforeResponses || 0) : t.cumulative;
      tokens += Math.max(ledger, measured);
    }
    let added = 0;
    let removed = 0;
    let topLanguage;
    let most = 0;
    for (const [language, code] of this.codeByLanguage) {
      added += code.added;
      removed += code.removed;
      if (code.added > most) {
        most = code.added;
        topLanguage = language;
      }
    }
    return {
      year: this.year,
      through: new Date(this.end - 1),
      tokens,
      projects: this.projects ?? (this.workspaces.size || null),
      projectLabel: this.projects === null ? 'workspaces used' : 'projects registered',
      prompts,
      days: this.days.size,
      streak: longestStreak(this.days),
      added, removed, topLanguage,
      share: most ? most / added : 0,
      signature: signature(this.words, this.hours, prompts),
      hours: this.hours,
      peak: this.hours.indexOf(Math.max(...this.hours)),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'local time',
    };
  }
}
