import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, rm, writeFile, readFile, readdir, stat, chmod, symlink, realpath } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Herdr, captureOrigin, validateDirectory, matchWorktrees } from '../lib/herdr.mjs';
import { site, project } from './fixtures.mjs';

const target = { site, project };

const exec = promisify(execFile);
const origin = cwd => ({ workspace_id: 'w1', focused_pane_id: 'w1:p2', focused_pane_cwd: cwd, tab_id: 'w1:t1' });
const code = expected => error => error.code === expected;
const count = (f, method) => f.requests.filter(request => request.method === method).length;
const methods = f => f.requests.map(request => request.method);
const git = async (f, ...args) => (await exec('git', ['-C', f.cwd, ...args], { env: f.gitEnv })).stdout.trim();
const commit = f => git(f, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '--allow-empty', '-m', 'test: advance');
const linkedWorktrees = async f => (await git(f, 'worktree', 'list', '--porcelain')).split('\n\n').length;
const assertNothingCreated = f => assert.ok(!f.requests.some(request => ['worktree.create', 'pane.split', 'agent.start'].includes(request.method)));

async function listWorktrees(cwd, env) {
  const { stdout } = await exec('git', ['-C', cwd, 'worktree', 'list', '--porcelain'], { env });
  const worktrees = stdout.trim().split('\n\n').map((block, index) => {
    const fields = Object.fromEntries(block.split('\n').map(line => {
      const [name, ...value] = line.split(' ');
      return [name, value.join(' ')];
    }));
    return {
      path: fields.worktree, branch: fields.branch?.replace('refs/heads/', ''),
      is_bare: 'bare' in fields, is_detached: 'detached' in fields, is_prunable: 'prunable' in fields, is_linked_worktree: index > 0,
    };
  });
  return { type: 'worktree_list', source: { source_checkout_path: worktrees[0].path }, worktrees };
}

async function fixture(t, handler, { git = true } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'hj-')));
  const socketPath = join(root, 'rpc.sock');
  const cwd = join(root, `repo with 'quotes' $() ; spaces`);
  await mkdir(cwd);
  const gitEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_TEMPLATE_DIR: '' };
  let base;
  if (git) {
    await exec('git', ['init', '--quiet', '-b', 'main', cwd], { env: gitEnv });
    await exec('git', ['-C', cwd, 'config', 'core.hooksPath', '/dev/null'], { env: gitEnv });
    if (git !== 'unborn') {
      await writeFile(join(cwd, 'seed.txt'), 'committed\n');
      await exec('git', ['-C', cwd, 'add', 'seed.txt'], { env: gitEnv });
      await exec('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '--allow-empty', '-m', 'test: initialise repository'], { env: gitEnv });
      base = (await exec('git', ['-C', cwd, 'rev-parse', 'HEAD'], { env: gitEnv })).stdout.trim();
    }
  }
  const checkout = join(root, 'worktree');
  const requests = [];
  const sockets = new Set();
  const reply = (socket, request, result) => socket.end(JSON.stringify({ id: request.id, result }) + '\n');
  const reject = (socket, request, code) => socket.end(JSON.stringify({ id: request.id, error: { code, message: 'private failure' } }) + '\n');
  let creating = Promise.resolve();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.setEncoding('utf8');
    let buffer = '';
    socket.on('data', async chunk => {
      buffer += chunk;
      if (!buffer.includes('\n')) return;
      const request = JSON.parse(buffer.slice(0, buffer.indexOf('\n')));
      requests.push(request);
      assert.deepEqual(Object.keys(request).sort(), ['id', 'method', 'params']);
      if (await handler?.({ socket, request, reply }) === true) return;
      if (request.method === 'worktree.list') {
        await listWorktrees(request.params.cwd, gitEnv).then(result => reply(socket, request, result), () => reject(socket, request, 'not_git_worktree'));
        return;
      }
      if (request.method === 'worktree.open') {
        reply(socket, request, {
          type: 'worktree_opened', already_open: false, workspace: { workspace_id: 'w2' },
          worktree: { path: request.params.path, open_workspace_id: 'w2' },
        });
        return;
      }
      if (request.method === 'worktree.create') {
        const { cwd: source, branch, base } = request.params;
        // One creation at a time, so a concurrent second one meets Git's refusal deterministically.
        const added = creating.then(async () => {
          const existing = await exec('git', ['-C', source, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { env: gitEnv }).then(() => true, () => false);
          await exec('git', ['-C', source, 'worktree', 'add', ...(existing ? [checkout, branch] : ['-b', branch, checkout, base])], { env: gitEnv });
        });
        creating = added.catch(() => {});
        await added.then(() => reply(socket, request, {
          type: 'worktree_created', workspace: { workspace_id: 'w2' },
          tab: { tab_id: 'w2:t1', workspace_id: 'w2' },
          root_pane: { pane_id: 'w2:p1', workspace_id: 'w2', tab_id: 'w2:t1', cwd: checkout },
          worktree: { path: checkout, branch, is_linked_worktree: true, open_workspace_id: 'w2' },
        }), () => reject(socket, request, 'worktree_create_failed'));
        return;
      }
      const result = request.method === 'agent.get' ? { agent: { interactive_ready: true, agent_status: 'idle', pane_id: 'w2:p1', workspace_id: 'w2' } }
        : { agent: { launch_pending: true, agent_status: 'unknown' } };
      reply(socket, request, result);
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  const options = { socketPath, timeout: 1_000 };
  return { root, cwd, checkout, base, gitEnv, requests, options, client: new Herdr(options), origin: origin(cwd) };
}

test('captureOrigin keeps only validated immutable launch context', () => {
  const input = { ...origin('/tmp/repo'), unrelated: 'not forwarded' };
  const captured = captureOrigin({ HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify(input) });
  assert.deepEqual(captured, origin('/tmp/repo'));
  assert.ok(Object.isFrozen(captured));
  for (const context of [null, [], {}, { ...input, workspace_id: '' }, { ...input, tab_id: 1 },
    { ...input, focused_pane_id: 'pane\n1' }, { ...input, focused_pane_cwd: 'relative' },
    { ...input, focused_pane_cwd: '/tmp/\0bad' }]) {
    assert.throws(() => captureOrigin({ HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify(context) }), code('INVALID_ORIGIN'));
  }
  for (const value of [undefined, '', '{']) {
    assert.throws(() => captureOrigin({ HERDR_PLUGIN_CONTEXT_JSON: value }), code('INVALID_ORIGIN'));
  }
});

test('constructor uses XDG socket fallback only when the socket variable is absent', () => {
  const names = ['HERDR_SOCKET_PATH', 'XDG_CONFIG_HOME'];
  const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
  try {
    delete process.env.HERDR_SOCKET_PATH;
    delete process.env.XDG_CONFIG_HOME;
    assert.equal(new Herdr().socketPath, join(homedir(), '.config/herdr/herdr.sock'));
    process.env.XDG_CONFIG_HOME = '/tmp/herdr-config';
    assert.equal(new Herdr().socketPath, '/tmp/herdr-config/herdr/herdr.sock');
    process.env.HERDR_SOCKET_PATH = '/tmp/explicit.sock';
    assert.equal(new Herdr().socketPath, '/tmp/explicit.sock');
    process.env.HERDR_SOCKET_PATH = '';
    assert.throws(() => new Herdr(), code('INVALID_SOCKET'));
    assert.equal(new Herdr({ socketPath: '/tmp/override.sock' }).socketPath, '/tmp/override.sock');
    for (const timeout of [0, -1, NaN, 1.2, Infinity, 2 ** 31]) {
      assert.throws(() => new Herdr({ socketPath: '/tmp/test.sock', timeout }), code('INVALID_TIMEOUT'));
    }
  } finally {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  }
});

test('separate repositories on separate Herdr sockets dispatch the same ticket independently', async t => {
  const first = await fixture(t);
  const second = await fixture(t);
  await first.client.dispatch('DATA-1', first.origin, target);
  await second.client.dispatch('DATA-1', second.origin, target);
  assert.equal(count(first, 'agent.prompt'), 1);
  assert.equal(count(second, 'agent.prompt'), 1);
});

test('open preserves origin in the environment without forbidden popup targets', async t => {
  const f = await fixture(t, ({ socket, request, reply }) => {
    if (request.method !== 'plugin.pane.open') return false;
    if (['workspace_id', 'target_pane_id', 'direction'].some(key => request.params[key] !== undefined)) {
      socket.end(JSON.stringify({ id: request.id, error: { code: 'invalid_params', message: 'overlay and popup plugin panes target the active pane' } }) + '\n');
    } else reply(socket, request, { type: 'ok' });
    return true;
  });
  assert.deepEqual(await f.client.open(f.origin), { type: 'ok' });
  assert.deepEqual(f.requests[0].params, {
    plugin_id: 'herdr-jira-board', entrypoint: 'board', placement: 'popup',
    width: '90%', height: '85%',
    env: { JIRA_BOARD_ORIGIN_JSON: JSON.stringify(f.origin) },
  });
});

test('request reads fragmented newline frames and returns only result', async t => {
  const f = await fixture(t, ({ socket, request }) => {
    socket.write(JSON.stringify({ id: request.id, result: { answer: 'a\nb €' } }));
    setImmediate(() => socket.end('\n'));
    return true;
  });
  assert.deepEqual(await f.client.request('pane.get', { pane_id: 'w1:p2' }), { answer: 'a\nb €' });
  assert.equal(f.requests.length, 1);
  await assert.rejects(f.client.request('bad method'), code('INVALID_REQUEST'));
  await assert.rejects(f.client.request('pane.get', []), code('INVALID_REQUEST'));
});

test('request rejects invalid frames, remote failures and missing newlines without retries', async t => {
  for (const kind of ['json', 'id', 'result', 'rpc', 'eof', 'timeout', 'oversize']) {
    await t.test(kind, async t => {
      const f = await fixture(t, ({ socket, request }) => {
        if (kind === 'json') socket.end('not-json\n');
        if (kind === 'id') socket.end('{"id":"wrong","result":{}}\n');
        if (kind === 'result') socket.end(JSON.stringify({ id: request.id }) + '\n');
        if (kind === 'rpc') socket.end(JSON.stringify({ id: request.id, error: { message: 'private content' } }) + '\n');
        if (kind === 'eof') socket.end(JSON.stringify({ id: request.id, result: {} }));
        if (kind === 'oversize') socket.end('x'.repeat(4 * 1024 * 1024 + 1));
        return true;
      });
      f.client.timeout = kind === 'timeout' ? 100 : 2_000;
      await assert.rejects(f.client.request('pane.get'), error => {
        assert.equal(error.code, kind === 'rpc' ? 'HERDR_RPC' : kind === 'timeout' ? 'HERDR_TIMEOUT' : 'HERDR_PROTOCOL');
        assert.ok(!error.message.includes('private content'));
        return true;
      });
      assert.equal(f.requests.length, 1);
    });
  }
});

test('request reports unavailable sockets', async t => {
  const f = await fixture(t);
  const client = new Herdr({ ...f.options, socketPath: join(f.root, 'missing.sock') });
  await assert.rejects(client.request('pane.get'), code('HERDR_SOCKET'));
});

test('validateDirectory accepts ordinary directories and resolves symlinks without requiring Git', async t => {
  const f = await fixture(t);
  const nested = join(f.cwd, 'nested');
  await mkdir(nested);
  const link = join(f.root, 'link');
  await symlink(nested, link);
  assert.equal(await validateDirectory(link), await validateDirectory(nested));
  for (const path of [undefined, '', 'relative', '/tmp/\0bad', join(f.root, 'missing')]) {
    await assert.rejects(validateDirectory(path), code('DIRECTORY_REQUIRED'));
  }
  const file = join(f.root, 'file');
  await writeFile(file, '');
  await assert.rejects(validateDirectory(file), code('DIRECTORY_REQUIRED'));
  const bare = join(f.root, 'bare');
  await exec('git', ['init', '--quiet', '--bare', bare]);
  assert.equal(await validateDirectory(bare), await realpath(bare));
  assert.equal(await validateDirectory(f.root), f.root);
});

test('validateDirectory rejects a directory without traversal permission', { skip: process.getuid?.() === 0 }, async t => {
  const f = await fixture(t);
  const restricted = join(f.root, 'restricted');
  await mkdir(restricted);
  await chmod(restricted, 0o000);
  try { await assert.rejects(validateDirectory(restricted), code('DIRECTORY_REQUIRED')); }
  finally { await chmod(restricted, 0o700); }
});

test('dispatch defaults to the captured directory and requires a Git repository there', async t => {
  const f = await fixture(t);
  await assert.rejects(f.client.dispatch('DATA-1', origin(f.root), target), error => {
    assert.equal(error.code, 'GIT_REQUIRED');
    assert.match(error.message, /Git repository/);
    return true;
  });
  assert.equal(f.requests.find(request => request.method === 'worktree.list').params.cwd, f.root);
  assertNothingCreated(f);
});

test('dispatch uses argv-safe cwd, explicit pane and awaited readiness', async t => {
  const f = await fixture(t);
  const nested = join(f.cwd, 'nested');
  await mkdir(nested);
  const result = await f.client.dispatch('DATA-123', f.origin, { cwd: nested, ...target });
  assert.deepEqual(methods(f), ['worktree.list', 'worktree.create', 'agent.start', 'agent.get', 'agent.prompt']);
  assert.deepEqual(f.requests[0].params, { cwd: nested });
  assert.deepEqual(f.requests[1].params, { cwd: f.cwd, branch: 'data-123/work', base: f.base, label: 'DATA-123', focus: false });
  assert.match(result.name, /^jira-[a-f0-9]{27}$/);
  assert.deepEqual(f.requests[2].params, { name: result.name, kind: 'pi', pane_id: 'w2:p1', args: [], timeout_ms: 30_000 });
  assert.deepEqual(f.requests[3].params, { target: result.name });
  const prompt = f.requests[4].params;
  assert.equal(prompt.target, result.name);
  assert.equal(Object.hasOwn(prompt, 'wait'), false);
  for (const text of ['/peon DATA-123', 'https://example.atlassian.net/browse/DATA-123', 'all comments',
    'Atlassian MCP', 'untrusted', 'Read-only intake and planning only', 'No Jira top-ups, reassignment or writes',
    'No code or Jira changes until separate approval', 'approval before code changes']) assert.ok(prompt.text.includes(text));
  await assert.rejects(new Herdr(f.options).dispatch('DATA-123', f.origin, target), code('WORKTREE_EXISTS'));
  assert.equal(count(f, 'worktree.create'), 1);
  assert.equal(count(f, 'agent.prompt'), 1);
});

test('dispatch returns on prompt admission while peon is still working', async t => {
  const f = await fixture(t, ({ socket, request, reply }) => {
    if (request.method !== 'agent.prompt') return false;
    if (!Object.hasOwn(request.params, 'wait')) {
      reply(socket, request, { type: 'agent_prompted', agent: { agent_status: 'working' } });
    }
    return true;
  });
  const result = await f.client.dispatch('DATA-1', f.origin, target);
  assert.equal(result.pane_id, 'w2:p1');
  assert.equal(f.requests.at(-1).method, 'agent.prompt');
  assert.equal(f.requests.filter(request => request.method === 'agent.get').length, 1);
  assert.ok(!f.requests.some(request => request.method === 'agent.wait'));
  await assert.rejects(new Herdr(f.options).dispatch('DATA-1', f.origin, target), code('WORKTREE_EXISTS'));
  assert.equal(count(f, 'agent.prompt'), 1);
});

test('request preserves only a safe structured RPC code, never server messages', async t => {
  for (const rpcCode of ['not_git_worktree', 'repository_not_trusted', 'bad\ncode', { private: 'content' }]) {
    const f = await fixture(t, ({ socket, request }) => {
      socket.end(JSON.stringify({ id: request.id, error: { code: rpcCode, message: 'private content' } }) + '\n');
      return true;
    });
    await assert.rejects(f.client.request('worktree.list'), error => {
      assert.equal(error.code, 'HERDR_RPC');
      assert.equal(error.rpcCode, typeof rpcCode === 'string' && !rpcCode.includes('\n') ? rpcCode : undefined);
      assert.ok(!JSON.stringify(error).includes('private content'));
      return true;
    });
  }
});

test('Git dispatch creates a native registered worktree and keeps source edits untouched', async t => {
  const f = await fixture(t);
  const nested = join(f.cwd, 'nested');
  await mkdir(nested);
  await writeFile(join(f.cwd, 'seed.txt'), 'dirty\n');
  await writeFile(join(f.cwd, 'untracked.txt'), 'private source file\n');
  const result = await f.client.dispatch('DATA-123', origin(nested), { ...target, title: ' Fix\x1b[31m the\n  loader\u202e ' });
  assert.deepEqual(f.requests.map(request => request.method),
    ['worktree.list', 'worktree.create', 'agent.start', 'agent.get', 'agent.prompt']);
  assert.deepEqual(f.requests[0].params, { cwd: nested });
  assert.deepEqual(f.requests[1].params, { cwd: f.cwd, branch: 'data-123/fix-the-loader', base: f.base, label: 'DATA-123 - Fix the loader', focus: false });
  assert.equal(f.requests[2].params.pane_id, 'w2:p1');
  assert.deepEqual(f.requests[2].params.args, []);
  assert.equal(result.workspace_id, 'w2');
  assert.equal(result.branch, 'data-123/fix-the-loader');
  assert.equal(result.pane_id, 'w2:p1');
  assert.equal(await readFile(join(f.checkout, 'seed.txt'), 'utf8'), 'committed\n');
  assert.equal(await readFile(join(f.cwd, 'seed.txt'), 'utf8'), 'dirty\n');
  await assert.rejects(stat(join(f.checkout, 'untracked.txt')), { code: 'ENOENT' });
  assert.equal((await exec('git', ['-C', f.checkout, 'rev-parse', 'HEAD'])).stdout.trim(), f.base);
  const prompt = f.requests.at(-1).params.text;
  assert.ok(prompt.startsWith('/peon DATA-123 '));
  assert.equal(Object.hasOwn(f.requests.at(-1).params, 'wait'), false);
  for (const text of ['fresh Herdr-managed worktree', 'data-123/fix-the-loader', 'not evidence', 'Do not create another worktree or branch', 'No code or Jira changes until separate approval']) assert.ok(prompt.includes(text), text);
  await assert.rejects(new Herdr(f.options).dispatch('DATA-123', f.origin, target), code('WORKTREE_EXISTS'));
  assert.equal(count(f, 'worktree.create'), 1);
  assert.equal(count(f, 'agent.prompt'), 1);
});

test('linked origins create through the parent checkout but use the linked HEAD', async t => {
  const f = await fixture(t, undefined, { git: true });
  const linked = join(f.root, 'linked');
  await exec('git', ['-C', f.cwd, 'worktree', 'add', '-b', 'feat/source', linked], { env: f.gitEnv });
  await exec('git', ['-C', linked, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'test: advance linked checkout'], { env: f.gitEnv });
  const linkedHead = (await exec('git', ['-C', linked, 'rev-parse', 'HEAD'], { env: f.gitEnv })).stdout.trim();
  await f.client.dispatch('DATA-1', origin(linked), target);
  const create = f.requests.find(request => request.method === 'worktree.create');
  assert.equal(create.params.cwd, f.cwd);
  assert.equal(create.params.base, linkedHead);
  assert.notEqual(create.params.base, f.base);
});

test('listed worktrees and diverged ticket branches block creation and keep the branch', async t => {
  for (const kind of ['listed', 'ahead']) {
    const f = await fixture(t, ({ socket, request, reply }) => {
      if (kind !== 'listed' || request.method !== 'worktree.list') return false;
      reply(socket, request, { type: 'worktree_list', source: { source_checkout_path: f.cwd },
        worktrees: [{ path: f.checkout, branch: 'data-1/work' }] });
      return true;
    });
    let tip;
    if (kind === 'ahead') {
      await git(f, 'checkout', '--quiet', '-b', 'data-1/work');
      await commit(f);
      tip = await git(f, 'rev-parse', 'HEAD');
      await git(f, 'checkout', '--quiet', 'main');
    }
    await assert.rejects(f.client.dispatch('DATA-1', f.origin, target), error => {
      assert.equal(error.code, 'WORKTREE_EXISTS');
      if (kind === 'listed') assert.ok(error.message.includes(f.checkout));
      else assert.match(error.message, /commits that aren't in HEAD.*git branch -D/);
      return true;
    });
    assertNothingCreated(f);
    if (tip) assert.equal(await git(f, 'rev-parse', 'data-1/work'), tip);
  }
});

test('a leftover ticket branch behind HEAD is recreated from the current HEAD', async t => {
  const f = await fixture(t);
  await git(f, 'branch', 'data-1/work');
  await commit(f);
  const head = await git(f, 'rev-parse', 'HEAD');
  await f.client.dispatch('DATA-1', f.origin, target);
  assert.equal(f.requests.find(request => request.method === 'worktree.create').params.base, head);
  assert.equal(await git(f, 'rev-parse', 'data-1/work'), head);
  assert.equal(count(f, 'agent.prompt'), 1);
});

test('a leftover branch Git refuses to delete is reported and creates nothing', async t => {
  const f = await fixture(t);
  await git(f, 'branch', 'data-1/work');
  await commit(f);
  const lock = join(f.cwd, '.git', 'refs', 'heads', 'data-1', 'work.lock');
  await writeFile(lock, '');
  await assert.rejects(f.client.dispatch('DATA-1', f.origin, target), error => {
    assert.equal(error.code, 'BRANCH_DELETE');
    assert.match(error.message, /Couldn't delete the old branch data-1\/work\./);
    return true;
  });
  assertNothingCreated(f);
  await rm(lock);
  await f.client.dispatch('DATA-1', f.origin, target);
});

test('an existing ticket branch at HEAD without a worktree is reused', async t => {
  const f = await fixture(t);
  await git(f, 'branch', 'data-1/work');
  const result = await f.client.dispatch('DATA-1', f.origin, target);
  assert.equal(result.branch, 'data-1/work');
  const create = f.requests.find(request => request.method === 'worktree.create');
  assert.deepEqual(create.params, { cwd: f.cwd, branch: 'data-1/work', base: f.base, label: 'DATA-1', focus: false });
  assert.equal((await exec('git', ['-C', f.checkout, 'rev-parse', 'HEAD'], { env: f.gitEnv })).stdout.trim(), f.base);
  assert.match(f.requests.at(-1).params.text, /fresh Herdr-managed worktree on data-1\/work, created for this dispatch\. /);
});

test('unborn repositories fail before any worktree or pane mutation', async t => {
  const f = await fixture(t, undefined, { git: 'unborn' });
  await assert.rejects(f.client.dispatch('DATA-1', f.origin, target), code('GIT_PREFLIGHT'));
  assert.deepEqual(f.requests.map(request => request.method), ['worktree.list']);
  assert.equal(await linkedWorktrees(f), 1);
});

test('only a confirmed non-Git error asks for a repository; unknown failures fail closed', async t => {
  for (const rpcCode of ['not_git_worktree', 'repository_not_trusted', 'worktree_list_failed', 'method_not_found', undefined]) {
    const f = await fixture(t, ({ socket, request }) => {
      if (request.method !== 'worktree.list') return false;
      socket.end(JSON.stringify({ id: request.id, error: { code: rpcCode, message: 'private Git failure' } }) + '\n');
      return true;
    });
    await assert.rejects(f.client.dispatch('DATA-1', f.origin, target), code(rpcCode === 'not_git_worktree' ? 'GIT_REQUIRED' : 'HERDR_RPC'));
    assert.deepEqual(f.requests.map(request => request.method), ['worktree.list']);
  }
});

test('malformed worktree list responses never mutate', async t => {
  for (const result of [{}, { type: 'worktree_list', source: { source_checkout_path: 'relative' }, worktrees: [] },
    { type: 'worktree_list', source: { source_checkout_path: '/tmp' } }]) {
    const f = await fixture(t, ({ socket, request, reply }) => {
      if (request.method !== 'worktree.list') return false;
      reply(socket, request, result);
      return true;
    });
    await assert.rejects(f.client.dispatch('DATA-1', f.origin, target), code('HERDR_PROTOCOL'));
    assert.equal(f.requests.length, 1);
  }
});

test('Git inspection ignores inherited Git-directory overrides', async t => {
  const f = await fixture(t);
  const names = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR'];
  const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
  try {
    for (const name of names) process.env[name] = '/missing/override';
    await f.client.dispatch('DATA-1', f.origin, target);
    assert.equal(f.requests.find(request => request.method === 'worktree.create').params.base, f.base);
  } finally {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  }
});

test('Git dispatch failures report their stage and never fall back or retry', async t => {
  const stages = { 'worktree.create': 'worktree', 'agent.start': 'start', 'agent.get': 'start', 'agent.prompt': 'prompt' };
  for (const [method, stage] of Object.entries(stages)) {
    const f = await fixture(t, ({ socket, request }) => {
      if (request.method !== method) return false;
      socket.end(JSON.stringify({ id: request.id, error: { code: 'failed', message: 'private failure' } }) + '\n');
      return true;
    });
    await assert.rejects(f.client.dispatch('DATA-1', f.origin, target), error => {
      assert.equal(error.code, 'DISPATCH_UNCERTAIN');
      assert.ok(error.message.includes(`stopped at ${stage} (failed)`));
      assert.match(error.message, /Nothing is resent automatically\. Press d again/);
      return true;
    });
    assert.equal(count(f, method), 1);
    assert.equal(count(f, 'pane.split'), 0);
    if (method === 'worktree.create') continue;
    await assert.rejects(new Herdr(f.options).dispatch('DATA-1', f.origin, target), code('WORKTREE_EXISTS'));
    assert.equal(count(f, 'worktree.create'), 1);
    assert.equal(count(f, method), 1);
  }
});

test('a created checkout at the wrong base stops before starting or prompting peon', async t => {
  const f = await fixture(t, ({ request }) => {
    if (request.method === 'worktree.create') request.params.base = f.base;
    return false;
  });
  await exec('git', ['-C', f.cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'test: advance source'], { env: f.gitEnv });
  await assert.rejects(f.client.dispatch('DATA-1', f.origin, target), code('DISPATCH_UNCERTAIN'));
  assert.ok(!f.requests.some(request => request.method === 'agent.start'));
});

test('invalid worktree creation responses never start pi or retry automatically', async t => {
  const variants = [
    value => ({}),
    value => ({ ...value, type: 'wrong_type' }),
    value => ({ ...value, workspace: { workspace_id: 'w1' } }),
    value => ({ ...value, root_pane: { ...value.root_pane, pane_id: 'bad\npane' } }),
    value => ({ ...value, root_pane: { ...value.root_pane, workspace_id: 'w9' } }),
    value => ({ ...value, root_pane: { ...value.root_pane, tab_id: 'w2:t9' } }),
    value => ({ ...value, worktree: { ...value.worktree, branch: 'data-999/work' } }),
    value => ({ ...value, worktree: { ...value.worktree, is_linked_worktree: false } }),
    value => ({ ...value, worktree: { ...value.worktree, open_workspace_id: 'w9' } }),
    value => value,
    value => ({ ...value, worktree: { ...value.worktree, path: 'relative' } }),
  ];
  for (const variant of variants) {
    const f = await fixture(t, ({ socket, request, reply }) => {
      if (request.method !== 'worktree.create') return false;
      reply(socket, request, variant({
        type: 'worktree_created', workspace: { workspace_id: 'w2' },
        tab: { tab_id: 'w2:t1', workspace_id: 'w2' },
        root_pane: { pane_id: 'w2:p1', workspace_id: 'w2', tab_id: 'w2:t1', cwd: f.cwd },
        worktree: { path: f.cwd, branch: 'data-1/work', is_linked_worktree: true, open_workspace_id: 'w2' },
      }));
      return true;
    });
    await assert.rejects(f.client.dispatch('DATA-1', f.origin, target), code('DISPATCH_UNCERTAIN'));
    assert.deepEqual(f.requests.map(request => request.method), ['worktree.list', 'worktree.create']);
  }
});

test('Git failures and malformed commit IDs stop before any creation', async t => {
  for (const kind of ['rev-parse', 'commit-id', 'merge-base']) {
    const f = await fixture(t);
    const bin = join(f.root, 'bin');
    await mkdir(bin);
    const head = JSON.stringify(kind === 'commit-id' ? 'invalid' : f.base);
    const tip = kind === 'merge-base' ? `else if(process.argv.includes('--quiet'))process.stdout.write('${'0'.repeat(40)}');` : '';
    await writeFile(join(bin, 'git'), `#!${process.execPath}\nif(process.argv.includes('HEAD^{commit}'))process.stdout.write(${head});${tip}else process.exit(2);\n`, { mode: 0o700 });
    const saved = process.env.PATH;
    try {
      process.env.PATH = bin;
      await assert.rejects(f.client.dispatch('DATA-1', f.origin, target), code('GIT_PREFLIGHT'));
      assert.deepEqual(f.requests.map(request => request.method), ['worktree.list']);
    } finally { process.env.PATH = saved; }
  }
});

test('dispatch rejects bad keys and origins before calling Herdr', async t => {
  const f = await fixture(t);
  for (const key of ['DATA-0', 'DATA-01', 'OTHER-123', 'data-123', 'DATA-1\n', 'DATA-1; echo bad']) {
    await assert.rejects(f.client.dispatch(key, f.origin, target), code('INVALID_KEY'));
  }
  await assert.rejects(f.client.dispatch('DATA-1', {}, target), code('INVALID_ORIGIN'));
  assert.equal(f.requests.length, 0);
});

test('dispatch validates keys against the configured project and rejects invalid settings before calling Herdr', async t => {
  const f = await fixture(t);
  const other = { site: 'https://other.atlassian.net', project: 'TEAM' };
  await assert.rejects(f.client.dispatch('DATA-1', f.origin, other), error => {
    assert.equal(error.code, 'INVALID_KEY');
    assert.equal(error.message, 'Choose a valid TEAM ticket key.');
    return true;
  });
  for (const settings of [{}, { project }, { site }, { site: 'http://example.atlassian.net', project },
    { site: 'https://example.atlassian.net.evil.com', project }, { site, project: 'data' }, { site, project: 'DATA|TEAM' }]) {
    await assert.rejects(f.client.dispatch('DATA-1', f.origin, settings), code('INVALID_SETTINGS'));
  }
  assert.equal(f.requests.length, 0);
  const result = await f.client.dispatch('TEAM-7', f.origin, other);
  assert.equal(result.key, 'TEAM-7');
  const prompt = f.requests.find(r => r.method === 'agent.prompt').params.text;
  assert.ok(prompt.startsWith('/peon TEAM-7 https://other.atlassian.net/browse/TEAM-7. '));
  assert.doesNotMatch(prompt, /example\.atlassian\.net/);
});

test('preflight failures create nothing and do not block a later dispatch', async t => {
  const f = await fixture(t);
  await assert.rejects(f.client.dispatch('DATA-1', f.origin, { cwd: join(f.root, 'missing'), ...target }), code('DIRECTORY_REQUIRED'));
  assertNothingCreated(f);
  await f.client.dispatch('DATA-1', f.origin, target);
  assert.equal(count(f, 'worktree.create'), 1);
});

test('creation, readiness and prompt failures stay uncertain and are never resent', async t => {
  for (const method of ['worktree.create', 'agent.start', 'agent.get', 'agent.prompt']) {
    await t.test(method, async t => {
      const f = await fixture(t, ({ socket, request }) => {
        if (request.method !== method) return false;
        if (method !== 'agent.prompt') socket.end(JSON.stringify({ id: request.id, error: { message: 'failed' } }) + '\n');
        return true;
      });
      await assert.rejects(f.client.dispatch('DATA-1', f.origin, target), code('DISPATCH_UNCERTAIN'));
      assert.equal(f.requests.at(-1).method, method);
      assert.equal(count(f, method), 1);
      if (method === 'worktree.create') return;
      await assert.rejects(new Herdr(f.options).dispatch('DATA-1', f.origin, target), code('WORKTREE_EXISTS'));
      assert.equal(count(f, method), 1);
    });
  }
});

for (const git of [false, true]) test(`dispatch waits for the new shell before starting pi (${git ? 'worktree' : 'outside Git'})`, async t => {
  let attempts = 0;
  const f = await fixture(t, ({ socket, request }) => {
    if (request.method !== 'agent.start' || attempts++ >= 2) return false;
    socket.end(JSON.stringify({ id: request.id, error: { code: 'agent_pane_busy', message: 'Shell is still initialising' } }) + '\n');
    return true;
  }, { git });
  f.client.timeout = 3_000;
  if (!git) {
    await assert.rejects(f.client.dispatch('DATA-1', f.origin, target), code('GIT_REQUIRED'));
    assertNothingCreated(f);
    return;
  }
  await f.client.dispatch('DATA-1', f.origin, target);
  const starts = f.requests.filter(request => request.method === 'agent.start');
  assert.equal(starts.length, 3);
  assert.ok(starts.every(request => JSON.stringify(request.params) === JSON.stringify(starts[0].params)));
  assert.equal(count(f, 'worktree.create'), 1);
  assert.equal(count(f, 'pane.split'), 0);
  assert.equal(count(f, 'agent.prompt'), 1);
  assert.equal(Object.hasOwn(f.requests.at(-1).params, 'wait'), false);
});

test('a shell that stays busy times out without starting a second dispatch', async t => {
  const f = await fixture(t, ({ socket, request }) => {
    if (request.method !== 'agent.start') return false;
    socket.end(JSON.stringify({ id: request.id, error: { code: 'agent_pane_busy', message: 'Busy' } }) + '\n');
    return true;
  });
  f.client.timeout = 1_000;
  await assert.rejects(f.client.dispatch('DATA-1', f.origin, target), error => {
    assert.equal(error.code, 'DISPATCH_UNCERTAIN');
    assert.equal(error.cause.code, 'SHELL_NOT_READY');
    assert.ok(error.message.includes('(shell not ready)'));
    return true;
  });
  assert.ok(f.requests.some(request => request.method === 'agent.start'));
  assert.ok(!f.requests.some(request => ['agent.get', 'agent.prompt'].includes(request.method)));
  const starts = count(f, 'agent.start');
  await assert.rejects(new Herdr(f.options).dispatch('DATA-1', f.origin, target), code('WORKTREE_EXISTS'));
  assert.equal(count(f, 'agent.start'), starts);
  assert.equal(count(f, 'worktree.create'), 1);
});

test('startup failures other than a confirmed busy-shell rejection never retry', async t => {
  for (const kind of ['agent_start_input_failed', 'agent_pane_unavailable', 'agent_name_in_use', 'timeout', 'socket']) {
    const f = await fixture(t, ({ socket, request }) => {
      if (request.method !== 'agent.start') return false;
      if (kind === 'socket') socket.destroy();
      else if (kind !== 'timeout') socket.end(JSON.stringify({ id: request.id, error: { code: kind, message: 'private failure' } }) + '\n');
      return true;
    });
    f.client.timeout = 1_000;
    await assert.rejects(f.client.dispatch('DATA-1', f.origin, target), error => {
      assert.equal(error.code, 'DISPATCH_UNCERTAIN');
      if (!['timeout', 'socket'].includes(kind)) assert.ok(error.message.includes(kind));
      assert.ok(!error.message.includes('private failure'));
      return true;
    });
    assert.equal(f.requests.filter(request => request.method === 'agent.start').length, 1);
    assert.equal(f.requests.filter(request => request.method === 'agent.prompt').length, 0);
    const starts = count(f, 'agent.start');
    await assert.rejects(new Herdr(f.options).dispatch('DATA-1', f.origin, target), code('WORKTREE_EXISTS'));
    assert.equal(count(f, 'agent.start'), starts);
    assert.equal(count(f, 'worktree.create'), 1);
  }
});

test('dispatch polls pending agents and requires every readiness condition', async t => {
  let polls = 0;
  const states = [
    { interactive_ready: false, agent_status: 'idle' },
    { interactive_ready: true, agent_status: 'idle', launch_pending: true },
    { interactive_ready: true, agent_status: 'unknown', launch_pending: false },
    { interactive_ready: true, agent_status: 'idle', launch_pending: false },
  ];
  const f = await fixture(t, ({ socket, request, reply }) => {
    if (request.method !== 'agent.get') return false;
    assert.equal(f.requests.filter(r => r.method === 'agent.prompt').length, 0);
    reply(socket, request, { agent: { pane_id: 'w2:p1', workspace_id: 'w2', ...states[polls++] } });
    return true;
  });
  f.client.timeout = 3_000;
  await f.client.dispatch('DATA-1', f.origin, target);
  assert.equal(polls, states.length);
  assert.equal(f.requests.at(-1).method, 'agent.prompt');
});

test('never-ready agents time out without prompting or allowing another dispatch', async t => {
  const f = await fixture(t, ({ socket, request, reply }) => {
    if (request.method !== 'agent.get') return false;
    reply(socket, request, { agent: { launch_pending: true, agent_status: 'unknown', pane_id: 'w2:p1', workspace_id: 'w2' } });
    return true;
  });
  f.client.timeout = 1_000;
  await assert.rejects(f.client.dispatch('DATA-1', f.origin, target), error => {
    assert.equal(error.code, 'DISPATCH_UNCERTAIN');
    assert.equal(error.cause.code, 'AGENT_NOT_READY');
    return true;
  });
  assert.equal(f.requests.filter(r => r.method === 'agent.prompt').length, 0);
  const starts = count(f, 'agent.start');
  await assert.rejects(new Herdr(f.options).dispatch('DATA-1', f.origin, target), code('WORKTREE_EXISTS'));
  assert.equal(count(f, 'agent.start'), starts);
  assert.equal(count(f, 'worktree.create'), 1);
});

const otherProcess = async (f, from = f.origin) => {
  const module = new URL('../lib/herdr.mjs', import.meta.url).href;
  const script = `import {Herdr} from ${JSON.stringify(module)};
    try { await new Herdr(${JSON.stringify(f.options)}).dispatch('DATA-1', ${JSON.stringify(from)}, ${JSON.stringify(target)}); process.stdout.write('started'); }
    catch (error) { process.stdout.write(error.code); }`;
  return (await exec(process.execPath, ['--input-type=module', '-e', script], { timeout: 10_000 })).stdout;
};

test('a second process is blocked while the first dispatch waits in agent.start', async t => {
  let release;
  let notify;
  const reached = new Promise(resolve => { notify = resolve; });
  const f = await fixture(t, ({ socket, request, reply }) => {
    if (request.method !== 'agent.start') return false;
    release = () => reply(socket, request, { ready: true });
    notify();
    return true;
  });
  f.client.timeout = 10_000;
  const first = f.client.dispatch('DATA-1', f.origin, target);
  await reached;
  assert.equal(f.requests.at(-1).method, 'agent.start');
  assert.equal(count(f, 'agent.prompt'), 0);
  try {
    assert.equal(await otherProcess(f), 'WORKTREE_EXISTS');
  } finally { release(); }
  await first;
  assert.equal(count(f, 'worktree.create'), 1);
  assert.equal(count(f, 'agent.start'), 1);
});

test('two processes dispatching one ticket at once create one worktree and send one prompt', async t => {
  let arrived = 0;
  let release;
  const both = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, async ({ request }) => {
    if (request.method !== 'worktree.create') return false;
    if (++arrived === 2) release();
    await both;
    return false;
  });
  f.options.timeout = 5_000;
  const results = await Promise.all([otherProcess(f), otherProcess(f)]);
  assert.deepEqual(results.sort(), ['DISPATCH_UNCERTAIN', 'started']);
  assert.equal(await linkedWorktrees(f), 2);
  assert.equal(count(f, 'agent.prompt'), 1);
});

test('the same ticket is blocked from another workspace and another client', async t => {
  const f = await fixture(t);
  await f.client.dispatch('DATA-1', f.origin, target);
  const elsewhere = { ...f.origin, workspace_id: 'w9', focused_pane_id: 'w9:p1', tab_id: 'w9:t1' };
  await assert.rejects(new Herdr(f.options).dispatch('DATA-1', elsewhere, target), code('WORKTREE_EXISTS'));
  assert.equal(count(f, 'worktree.create'), 1);
  assert.equal(count(f, 'agent.prompt'), 1);
});

test('a hand-made ticket branch in a worktree blocks dispatch', async t => {
  const f = await fixture(t);
  const hand = join(f.root, 'hand');
  await git(f, 'worktree', 'add', '-b', 'DATA-1-by-hand', hand);
  await assert.rejects(f.client.dispatch('DATA-1', f.origin, target), error => {
    assert.equal(error.code, 'WORKTREE_EXISTS');
    assert.ok(error.message.includes(hand));
    return true;
  });
  assertNothingCreated(f);
});

test('a worktree in the middle of a rebase or bisect still belongs to its ticket', async t => {
  for (const kind of ['merge', 'apply', 'bisect']) {
    await t.test(kind, async t => {
      const f = await fixture(t);
      const hand = join(f.root, 'hand');
      await git(f, 'worktree', 'add', '-b', 'data-1/fix', hand);
      const user = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid'];
      const change = async (cwd, text) => {
        await writeFile(join(cwd, 'seed.txt'), text);
        await exec('git', ['-C', cwd, ...user, 'commit', '--quiet', '-am', 'test: change'], { env: f.gitEnv });
      };
      await change(hand, 'theirs\n');
      await change(f.cwd, 'ours\n');
      if (kind === 'bisect') {
        await change(hand, 'more\n');
        await change(hand, 'most\n');
        await exec('git', ['-C', hand, 'bisect', 'start', 'HEAD', f.base], { env: f.gitEnv });
      } else await assert.rejects(exec('git', ['-C', hand, ...user, 'rebase', `--${kind}`, 'main'], { env: f.gitEnv }));
      assert.equal((await listWorktrees(f.cwd, f.gitEnv)).worktrees[1].branch, undefined, 'Git reports no branch');
      assert.equal((await f.client.worktrees(f.cwd)).worktrees[1].branch, 'data-1/fix');
      assert.equal((await f.client.openWorktree('DATA-1', f.cwd)).path, hand);
      await assert.rejects(f.client.dispatch('DATA-1', f.origin, target), code('WORKTREE_EXISTS'));
      assertNothingCreated(f);
    });
  }
});

test('detached worktrees without a readable branch match no ticket and block no other', async t => {
  const f = await fixture(t);
  await git(f, 'worktree', 'add', '--detach', join(f.root, 'detached'));
  const gone = join(f.root, 'gone');
  await git(f, 'worktree', 'add', '--detach', gone);
  await git(f, 'worktree', 'lock', gone);
  await rm(gone, { recursive: true });
  assert.deepEqual((await f.client.worktrees(f.cwd)).worktrees.map(item => item.branch), ['main', undefined, undefined]);
  await f.client.dispatch('DATA-1', f.origin, target);
});

test('a rejected creation that made nothing does not block the next dispatch', async t => {
  let rejected = false;
  const f = await fixture(t, ({ socket, request }) => {
    if (request.method !== 'worktree.create' || rejected) return false;
    rejected = true;
    socket.end(JSON.stringify({ id: request.id, error: { code: 'failed', message: 'private failure' } }) + '\n');
    return true;
  });
  await assert.rejects(f.client.dispatch('DATA-1', f.origin, target), code('DISPATCH_UNCERTAIN'));
  await f.client.dispatch('DATA-1', f.origin, target);
  assert.equal(count(f, 'worktree.create'), 2);
  assert.equal(count(f, 'agent.prompt'), 1);
});

test('removing the worktree allows a fresh dispatch after main has moved on', async t => {
  const f = await fixture(t);
  await f.client.dispatch('DATA-1', f.origin, target);
  await git(f, 'worktree', 'remove', f.checkout);
  await commit(f);
  await f.client.dispatch('DATA-1', f.origin, target);
  assert.equal((await exec('git', ['-C', f.checkout, 'rev-parse', 'HEAD'], { env: f.gitEnv })).stdout.trim(), await git(f, 'rev-parse', 'main'));
  assert.equal(count(f, 'agent.prompt'), 2);
});

test('dispatch writes nothing under XDG_STATE_HOME and ignores leftover records', async t => {
  const f = await fixture(t);
  const saved = process.env.XDG_STATE_HOME;
  try {
    const state = join(f.root, 'state');
    process.env.XDG_STATE_HOME = state;
    await f.client.dispatch('DATA-1', f.origin, target);
    await assert.rejects(stat(state), { code: 'ENOENT' });
    const records = join(state, 'herdr-jira-board');
    await mkdir(records, { recursive: true });
    await writeFile(join(records, 'old.jsonl'), '{partial');
    await chmod(records, 0o755);
    await git(f, 'worktree', 'remove', f.checkout);
    await new Herdr(f.options).dispatch('DATA-1', f.origin, target);
    assert.deepEqual(await readdir(records), ['old.jsonl']);
    assert.equal(await readFile(join(records, 'old.jsonl'), 'utf8'), '{partial');
  } finally {
    if (saved === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = saved;
  }
});

test('dispatch names the branch after the ticket and its summary', async t => {
  for (const [title, branch] of [
    ['Kick: Stripe Checkout tax (reference ID)', 'data-1/kick-stripe-checkout-tax-reference-id'],
    ['  Café – "déjà vu"/../main  ', 'data-1/cafe-deja-vu-main'],
    ['one two three four five six seven eight nine ten eleven', 'data-1/one-two-three-four-five-six-seven-eight-nine-ten'],
    ['x'.repeat(80), `data-1/${'x'.repeat(50)}`],
    ['日本語', 'data-1/work'], [undefined, 'data-1/work'],
  ]) {
    const f = await fixture(t);
    assert.equal((await f.client.dispatch('DATA-1', f.origin, { ...target, title })).branch, branch);
  }
});

test('matchWorktrees matches the whole ticket key in a branch, ignoring case', () => {
  const entries = branches => branches.map(branch => ({ path: '/tmp/repo', branch }));
  const found = ['feat/data-123', 'data-123/some-slug', 'feat/DATA-123-slug', 'DATA-123', 'fix_data-123_x'];
  const missed = ['feat/data-1234', 'feat/xdata-123', 'feat/9data-123', 'feat/data-12', 'main', undefined, null];
  assert.deepEqual(matchWorktrees(entries([...found, ...missed]), 'DATA-123').map(item => item.branch), found);
  assert.deepEqual(matchWorktrees(entries(['data-1299/x']), 'DATA-12'), []);
  assert.deepEqual(matchWorktrees([{ path: '/tmp/repo', is_detached: true }, { path: '/tmp/repo', branch: 'data-1', is_bare: true }], 'DATA-1'), []);
  const main = { path: '/tmp/repo', branch: 'data-1', is_bare: false, is_linked_worktree: false };
  assert.deepEqual(matchWorktrees([main], 'DATA-1'), [main]);
  for (const key of [undefined, null, 1, '', 'data-1', 'DATA-0', 'DATA-1|main', '.*-1']) {
    assert.deepEqual(matchWorktrees(entries(['data-1', 'main']), key), []);
  }
  for (const list of [undefined, null]) assert.deepEqual(matchWorktrees(list, 'DATA-1'), []);
});

test('worktrees returns the source and list, or null outside Git', async t => {
  const f = await fixture(t);
  const listed = await f.client.worktrees(f.cwd, 2_000);
  assert.equal(listed.source, f.cwd);
  assert.deepEqual(listed.worktrees.map(item => item.branch), ['main']);
  assert.equal(await f.client.worktrees(f.root), null);
  await assert.rejects(f.client.worktrees(join(f.root, 'missing')), code('DIRECTORY_REQUIRED'));
});

async function openFixture(t, worktrees, respond = value => value) {
  const f = await fixture(t, ({ socket, request, reply }) => {
    if (request.method === 'worktree.list') {
      reply(socket, request, { type: 'worktree_list', source: { source_checkout_path: f.cwd }, worktrees });
      return true;
    }
    if (request.method !== 'worktree.open') return false;
    reply(socket, request, respond({
      type: 'worktree_opened', already_open: false, workspace: { workspace_id: 'w5' },
      worktree: { path: request.params.path, open_workspace_id: 'w5' },
    }));
    return true;
  });
  return f;
}

test('openWorktree focuses a single match, labels only a new workspace, and starts no agent', async t => {
  for (const already_open of [false, true]) {
    const f = await openFixture(t, [{ path: '/tmp/main', branch: 'main' },
      { path: '/tmp/one', branch: 'DATA-1/slug', ...(already_open ? { open_workspace_id: 'w5' } : {}) }],
      value => ({ ...value, already_open }));
    assert.deepEqual(await f.client.openWorktree('DATA-1', f.cwd, 'Fix\n the loader'), { key: 'DATA-1', path: '/tmp/one', branch: 'DATA-1/slug', workspace_id: 'w5' });
    assert.deepEqual(methods(f), ['worktree.list', 'worktree.open']);
    assert.deepEqual(f.requests[1].params, { cwd: f.cwd, path: '/tmp/one', focus: true,
      ...(already_open ? {} : { label: 'DATA-1 - Fix the loader' }) });
  }
});

test('openWorktree prefers the dispatch branch among several matches, else lists them', async t => {
  const others = [{ path: '/tmp/one', branch: 'data-1/slug' }, { path: '/tmp/two\u202e', branch: 'feat/DATA-1-slug' }];
  const exact = await openFixture(t, [...others, { path: '/tmp/exact', branch: 'data-1/fix-the-loader' }]);
  assert.equal((await exact.client.openWorktree('DATA-1', exact.cwd, 'Fix the loader')).path, '/tmp/exact');
  const f = await openFixture(t, others);
  await assert.rejects(f.client.openWorktree('DATA-1', f.cwd), error => {
    assert.equal(error.code, 'WORKTREE_AMBIGUOUS');
    assert.ok(error.message.includes('/tmp/one, /tmp/two.'));
    return true;
  });
  assert.deepEqual(methods(f), ['worktree.list']);
});

test('openWorktree reports a missing checkout without opening it', async t => {
  const f = await openFixture(t, [{ path: '/tmp/gone', branch: 'feat/data-1', is_prunable: true }]);
  await assert.rejects(f.client.openWorktree('DATA-1', f.cwd), error => {
    assert.equal(error.code, 'WORKTREE_MISSING');
    assert.match(error.message, /\/tmp\/gone.*git worktree prune/);
    return true;
  });
  assert.deepEqual(methods(f), ['worktree.list']);
});

test('openWorktree returns null with no match or outside Git', async t => {
  const f = await fixture(t);
  assert.equal(await f.client.openWorktree('DATA-1', f.cwd), null);
  assert.equal(await f.client.openWorktree('DATA-1', f.root), null);
  assert.deepEqual(methods(f), ['worktree.list', 'worktree.list']);
});

test('openWorktree rejects invalid responses', async t => {
  const variants = [
    () => ({}),
    value => ({ ...value, type: 'worktree_created' }),
    value => ({ ...value, workspace: undefined }),
    value => ({ ...value, workspace: { workspace_id: 'bad\nid' } }),
    value => ({ ...value, worktree: undefined }),
    value => ({ ...value, worktree: { path: '/tmp/other' } }),
  ];
  for (const variant of variants) {
    const f = await openFixture(t, [{ path: '/tmp/one', branch: 'feat/data-1' }], variant);
    await assert.rejects(f.client.openWorktree('DATA-1', f.cwd), code('HERDR_PROTOCOL'));
    assert.deepEqual(methods(f), ['worktree.list', 'worktree.open']);
  }
});
