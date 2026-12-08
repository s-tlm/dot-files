import { safeText } from './browser.mjs';

// Pending changes sit on top of the issues Jira last confirmed, so dropping one is an exact rollback.
export class Writes {
  #confirmed;
  #pending = [];
  #warnings = new Set();
  #queue = Promise.resolve();

  constructor(issues, { onChange = () => {} } = {}) {
    this.#confirmed = issues;
    this.onChange = onChange;
  }

  get size() { return this.#pending.length; }

  issues() {
    return this.#confirmed.map(issue => this.#pending.reduce((current, { key, patch }) =>
      (key === current.key && patch ? { ...current, fields: { ...current.fields, ...patch } } : current), issue));
  }

  // A pending write outranks an older warning on the same ticket.
  marks() {
    const marks = {};
    for (const key of this.#warnings) marks[key] = 'warning';
    for (const { key } of this.#pending) marks[key] = 'pending';
    return marks;
  }

  // Pending changes stay on top of the new issues until they settle.
  replace(issues) {
    this.#confirmed = issues;
    this.#warnings.clear();
    this.onChange();
  }

  // One queue runs writes, refreshes and reads that depend on them in order, so no two writes reach Jira at once.
  run(task) {
    const next = this.#queue.then(task);
    this.#queue = next.catch(() => {});
    return next;
  }

  idle() { return this.#queue; }

  // Resolves once the write settles; it never rejects, and reports its outcome through `onChange`.
  enqueue({ key, label, patch = null, write, read = null, hint = '', onSuccess = () => {} }) {
    const entry = { key, patch };
    this.#pending.push(entry);
    this.#warnings.delete(key);
    this.onChange();
    const settle = ({ issue, keep = false, warn = false } = {}) => {
      this.#pending.splice(this.#pending.indexOf(entry), 1);
      if (issue) this.#confirmed = this.#confirmed.map(current => (current.key === issue.key ? issue : current));
      else if (keep && patch) this.#confirmed = this.#confirmed.map(current => (current.key === key ? { ...current, fields: { ...current.fields, ...patch } } : current));
      if (warn) this.#warnings.add(key);
    };
    const suffix = hint ? ` ${hint}` : '';
    return this.run(async () => {
      let message, kind = 'alert';
      try {
        const result = await write();
        // A failed clean-up must not report an accepted write as failed.
        try { await onSuccess(); } catch { /* The write still succeeded. */ }
        try {
          settle({ issue: read ? (result?.key === key ? result : await read()) : null, keep: true });
          [message, kind] = [`${key}: ${label} confirmed.`, 'notice'];
        } catch {
          settle({ keep: true });
          message = `${key}: ${label} was accepted, but the board couldn't read it back. Check Jira before repeating it.`;
        }
      } catch (error) {
        const reason = safeText(error?.message);
        if (!error?.uncertain) {
          settle();
          message = `${key}: ${label} failed${patch ? ', so the board shows the previous value' : ''}. ${reason}${suffix}`;
        } else {
          try {
            if (!read) throw new Error('No read-back for this write.');
            settle({ issue: await read() });
            message = `${key}: ${label} may not have applied. The board shows what Jira holds now. ${reason}${suffix}`;
          } catch {
            settle({ keep: true, warn: true });
            message = `${key}: ${label} may not have applied, and the board couldn't check. Check Jira before repeating it. ${reason}${suffix}`;
          }
        }
      }
      this.onChange(message, kind);
    });
  }
}
