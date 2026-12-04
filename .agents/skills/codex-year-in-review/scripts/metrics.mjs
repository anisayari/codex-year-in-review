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
    this.aliases = new Map();
    this.projects = null;
    this.workspaces = new Set();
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
    id = this.aliases.get(id) ?? id;
    if (!this.threads.has(id)) {
      this.threads.set(id, { id, created: 0, updated: 0, ledger: 0, direct: 0, cumulative: 0 });
    }
    return this.threads.get(id);
  }

  response(thread, id, amount) {
    if (!amount) return;
    thread.hasResponseRecords = true;
    if (this.responses.has(id)) {
      // Neither lifetime counter can safely supplement a response shared by two threads.
      const owner = this.responses.get(id);
      if (owner !== thread) owner.repeatedResponse = thread.repeatedResponse = true;
      return;
    }
    this.responses.set(id, thread);
    thread.direct += amount;
  }

  prompt(thread, time, text, { id, client, trigger, turn, started, source } = {}) {
    if (!this.contains(time) || !isPersonal(thread, trigger, client)) return;
    const message = personalText(text);
    if (!message) return;
    const hash = digest(message.replace(/\s+/g, ' '));
    const key = thread.id + '/' + hash;
    const identity = client ? client + '/' + hash : id && thread.id + '/' + id + '/' + hash;
    const event = turn && thread.id + '/' + turn + '/' + hash;
    if ((identity && this.prompts.has(identity)) || (event && this.prompts.has(event))) return;
    const times = this.messageTimes.get(key) ?? [];
    if (source === 'history') {
      // A CLI send can precede its persisted item by minutes. Pair each send once,
      // keeping its original timestamp even if the item arrived after midnight.
      const stamp = 'cli/' + key + '/' + time;
      if (this.prompts.has(stamp)) return;
      this.prompts.add(stamp);
      const match = times.find(old => old.source !== 'history' &&
        time >= (old.started || old.time) - 5500 && time < old.time + 5500);
      if (match) {
        match.source = source;
        match.time = time;
        return;
      }
    } else if (times.some(old => old.time === time || (old.source !== source && Math.abs(time - old.time) < 5500))) return;
    if (identity) this.prompts.add(identity);
    if (event) this.prompts.add(event);
    times.push({ time, started, source });
    this.messageTimes.set(key, times);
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
    // Bin activity only after CLI history has supplied the original send times.
    const hours = Array(24).fill(0);
    const days = new Set();
    for (const entries of this.messageTimes.values()) {
      for (const {time} of entries) {
        const date = new Date(time);
        hours[date.getHours()]++;
        days.add(calendarDay(date));
      }
    }
    const prompts = hours.reduce((sum, n) => sum + n, 0);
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
      if (t.indexed && t.covered === undefined && t.created < this.end && t.updated >= this.start) {
        this.warnings.add('Some indexed threads have no local rollout. Unverified inherited counters are excluded.');
      }
    }
    let added = 0;
    let removed = 0;
    let topLanguage;
    let most = 0;
    for (const [language, code] of this.codeByLanguage) {
      added += code.added;
      removed += code.removed;
      // Independent streams can finish in any order. Resolve ties consistently.
      if (code.added > most || (most && code.added === most && language < topLanguage)) {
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
      days: days.size,
      streak: longestStreak(days),
      added, removed, topLanguage,
      share: most ? most / added : 0,
      signature: signature(this.words, hours, prompts),
      hours,
      peak: hours.indexOf(Math.max(...hours)),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'local time',
    };
  }
}
