import test from 'node:test';
import assert from 'node:assert/strict';
import { Writes } from '../lib/writes.mjs';

const todo = { name: 'To Do', statusCategory: { key: 'new' } };
const progress = { name: 'In Progress', statusCategory: { key: 'indeterminate' } };
const issue = (key, fields = {}) => ({ key, fields: { summary: key, status: todo, points: null, ...fields } });
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
};
const uncertain = message => Object.assign(new Error(message), { uncertain: true });
function store(issues = [issue('DATA-1'), issue('DATA-2')]) {
  const changes = [];
  const writes = new Writes(issues, { onChange: (message, kind) => changes.push(message ? [kind, message] : 'render') });
  return { writes, changes, messages: () => changes.filter(change => change !== 'render') };
}
const field = (writes, key, name) => writes.issues().find(i => i.key === key).fields[name];

test('a pending change shows before the write settles and merges with the read-back', async () => {
  const { writes, changes, messages } = store();
  const write = deferred();
  const settled = writes.enqueue({ key: 'DATA-1', label: 'status change', patch: { status: progress }, write: () => write.promise,
    read: async () => issue('DATA-1', { status: progress, assignee: { accountId: 'me' } }) });
  assert.equal(field(writes, 'DATA-1', 'status'), progress);
  assert.deepEqual(writes.marks(), { 'DATA-1': 'pending' });
  assert.equal(writes.size, 1);
  assert.deepEqual(changes, ['render']);
  write.resolve({});
  await settled;
  assert.deepEqual(field(writes, 'DATA-1', 'assignee'), { accountId: 'me' }, 'post-function changes come from the read-back');
  assert.deepEqual(writes.marks(), {});
  assert.deepEqual(messages(), [['notice', 'DATA-1: status change confirmed.']]);
});

test('a write that returns the ticket skips the extra read', async () => {
  const { writes } = store();
  let reads = 0;
  await writes.enqueue({ key: 'DATA-1', label: 'story points change', patch: { points: 5 },
    write: async () => issue('DATA-1', { points: 5 }), read: async () => { reads++; return issue('DATA-1'); } });
  assert.equal(reads, 0);
  assert.equal(field(writes, 'DATA-1', 'points'), 5);
});

test('a definite rejection rolls back only its own change', async () => {
  const { writes, messages } = store();
  const first = deferred(), second = deferred();
  const a = writes.enqueue({ key: 'DATA-1', label: 'status change', patch: { status: progress }, write: () => first.promise, read: async () => issue('DATA-1', { status: progress }) });
  const b = writes.enqueue({ key: 'DATA-1', label: 'story points change', patch: { points: 8 }, write: () => second.promise, read: async () => issue('DATA-1', { points: 8 }) });
  assert.deepEqual([field(writes, 'DATA-1', 'status'), field(writes, 'DATA-1', 'points')], [progress, 8]);
  first.reject(new Error('Jira HTTP 400: Request rejected.'));
  await a;
  assert.deepEqual([field(writes, 'DATA-1', 'status'), field(writes, 'DATA-1', 'points')], [todo, 8]);
  assert.equal(writes.size, 1);
  second.resolve({});
  await b;
  assert.deepEqual([field(writes, 'DATA-1', 'status'), field(writes, 'DATA-1', 'points')], [todo, 8]);
  assert.match(messages()[0][1], /^DATA-1: status change failed, so the board shows the previous value\. Jira HTTP 400/);
});

test('writes run one at a time in order', async () => {
  const { writes } = store();
  const order = [];
  const first = deferred();
  const a = writes.enqueue({ key: 'DATA-1', label: 'a', write: async () => { order.push('a start'); await first.promise; order.push('a end'); } });
  const b = writes.enqueue({ key: 'DATA-2', label: 'b', write: async () => { order.push('b start'); } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order, ['a start']);
  first.resolve();
  await Promise.all([a, b]);
  assert.deepEqual(order, ['a start', 'a end', 'b start']);
});

test('an uncertain write reads the ticket back and shows what Jira holds', async () => {
  const { writes, messages } = store();
  await writes.enqueue({ key: 'DATA-1', label: 'story points change', patch: { points: 5 },
    write: async () => { throw uncertain('Write outcome is uncertain.'); }, read: async () => issue('DATA-1', { points: 3 }) });
  assert.equal(field(writes, 'DATA-1', 'points'), 3);
  assert.deepEqual(writes.marks(), {});
  assert.match(messages()[0][1], /may not have applied\. The board shows what Jira holds now/);
});

test('an uncertain write keeps its value with a warning when the read-back fails too', async () => {
  const { writes, messages } = store();
  await writes.enqueue({ key: 'DATA-1', label: 'story points change', patch: { points: 5 },
    write: async () => { throw uncertain('Write outcome is uncertain.'); }, read: async () => { throw new Error('Read failed'); } });
  assert.equal(field(writes, 'DATA-1', 'points'), 5);
  assert.deepEqual(writes.marks(), { 'DATA-1': 'warning' });
  assert.match(messages()[0][1], /couldn't check\. Check Jira before repeating it/);
  writes.enqueue({ key: 'DATA-1', label: 'another change', write: () => new Promise(() => {}) });
  assert.deepEqual(writes.marks(), { 'DATA-1': 'pending' });
});

test('an accepted write keeps its value when the read-back fails', async () => {
  const { writes, messages } = store();
  await writes.enqueue({ key: 'DATA-1', label: 'status change', patch: { status: progress },
    write: async () => ({}), read: async () => { throw new Error('Read failed'); } });
  assert.equal(field(writes, 'DATA-1', 'status'), progress);
  assert.deepEqual(writes.marks(), {});
  assert.deepEqual(messages(), [['alert', "DATA-1: status change was accepted, but the board couldn't read it back. Check Jira before repeating it."]]);
});

test('a comment runs its clean-up only on success and keeps the hint on failure', async () => {
  const { writes, messages } = store();
  let cleaned = 0;
  await writes.enqueue({ key: 'DATA-1', label: 'comment', write: async () => { throw new Error('Jira HTTP 403'); }, hint: 'Draft kept.', onSuccess: () => { cleaned++; } });
  await writes.enqueue({ key: 'DATA-1', label: 'comment', write: async () => { throw uncertain('Write outcome is uncertain.'); }, hint: 'Draft kept.', onSuccess: () => { cleaned++; } });
  assert.equal(cleaned, 0);
  assert.deepEqual(writes.marks(), { 'DATA-1': 'warning' }, 'a comment has no read-back, so an uncertain one stays flagged');
  await writes.enqueue({ key: 'DATA-1', label: 'comment', write: async () => ({ id: '1' }), onSuccess: () => { cleaned++; throw new Error('rm failed'); } });
  assert.equal(cleaned, 1);
  assert.deepEqual(messages().map(([kind, text]) => [kind, text.endsWith('Draft kept.')]), [['alert', true], ['alert', true], ['notice', false]]);
  assert.equal(messages()[0][1], 'DATA-1: comment failed. Jira HTTP 403 Draft kept.');
});

test('a refresh keeps pending changes on top and clears warnings', async () => {
  const { writes } = store();
  await writes.enqueue({ key: 'DATA-2', label: 'x', patch: { points: 1 }, write: async () => { throw uncertain('x'); }, read: async () => { throw new Error('x'); } });
  const write = deferred();
  const settled = writes.enqueue({ key: 'DATA-1', label: 'story points change', patch: { points: 5 }, write: () => write.promise, read: async () => issue('DATA-1', { points: 5, summary: 'Renamed' }) });
  writes.replace([issue('DATA-1', { summary: 'Renamed' }), issue('DATA-3')]);
  assert.deepEqual(writes.issues().map(i => [i.key, i.fields.points]), [['DATA-1', 5], ['DATA-3', null]]);
  assert.deepEqual(writes.marks(), { 'DATA-1': 'pending' });
  write.resolve({});
  await settled;
  assert.equal(field(writes, 'DATA-1', 'summary'), 'Renamed');
});

test('run queues a task behind pending writes, and idle waits for both', async () => {
  const { writes } = store();
  const write = deferred();
  const order = [];
  writes.enqueue({ key: 'DATA-1', label: 'x', write: async () => { await write.promise; order.push('write'); } });
  const refresh = writes.run(async () => { order.push('refresh'); throw new Error('Read failed'); });
  const idle = writes.idle();
  write.resolve();
  await assert.rejects(refresh, /Read failed/);
  await idle;
  assert.deepEqual(order, ['write', 'refresh']);
  await writes.enqueue({ key: 'DATA-1', label: 'y', write: async () => { order.push('after'); } });
  assert.equal(order.at(-1), 'after', 'a failed task never blocks the queue');
});
