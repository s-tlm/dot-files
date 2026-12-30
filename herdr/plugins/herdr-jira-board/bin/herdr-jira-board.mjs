#!/usr/bin/env node
import { mkdtemp, rm, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { loadCredentials } from '../lib/credentials.mjs';
import { Jira } from '../lib/jira.mjs';
import { Herdr, captureOrigin, matchWorktrees } from '../lib/herdr.mjs';
import { POINTS, choose, confirm, editComment, assignees, filtered, run, safeText } from '../lib/browser.mjs';
import { browse } from '../lib/board.mjs';
import { loadView, saveView } from '../lib/view.mjs';
import { Writes } from '../lib/writes.mjs';

async function main() {
  const command = process.argv[2];
  if (command === 'open') {
    const origin = captureOrigin();
    await new Herdr().open(origin);
    return;
  }
  if (command && !['auth', 'check'].includes(command)) throw new Error('Usage: herdr-jira-board [open|auth|check]');
  const origin = ['auth', 'check'].includes(command) ? null : captureOrigin({ ...process.env,
    HERDR_PLUGIN_CONTEXT_JSON: process.env.JIRA_BOARD_ORIGIN_JSON || process.env.HERDR_PLUGIN_CONTEXT_JSON });
  process.stderr.write('Loading Jira credentials from Keychain...\n');
  const config = await loadCredentials();
  const jira = await new Jira(config).init();
  if (command === 'auth') {
    const scope = await jira.scope();
    process.stdout.write(`Jira credential verified for your identity, board, filter and sprints. ${safeText(scope.state ?? scope.sprint.name)}\n`);
    return;
  }
  process.stderr.write('Loading the active board sprint...\n');
  let snapshot = await jira.snapshot();
  if (command === 'check') {
    process.stdout.write(`${safeText(snapshot.state)}: ${snapshot.issues.length} scoped tickets\n`);
    return;
  }
  let saving = Promise.resolve();
  const dir = await mkdtemp(join(tmpdir(), 'herdr-jira-board-'));
  await chmod(dir, 0o700);
  const cleanup = async () => { await rm(dir, { recursive: true, force: true }); };
  const signal = () => { cleanup().finally(() => process.exit(130)); };
  process.once('SIGINT', signal);
  process.once('SIGTERM', signal);
  try {
    const herdr = new Herdr();
    // The query and selection always start fresh; only the preview, sort and assignee filter persist.
    let state = { assignee: 'all', query: '', selected: undefined, header: snapshot.state, notice: '', alert: '', me: jira.me.accountId, ...await loadView() };
    // Saves run one at a time so a later view never loses a race with an earlier one.
    const remember = () => { const view = { ...state }; saving = saving.then(() => saveView(view)); };
    // `shown` is the alert text the board has displayed; anything added after it is still unseen.
    let open = null, shown = '';
    const alert = message => { state.alert = [state.alert, message].filter(Boolean).join('  '); };
    let worktrees = [];
    // Never rejects, so a Git failure can't take the board down.
    const loadWorktrees = async () => {
      try {
        worktrees = (await herdr.worktrees(origin.focused_pane_cwd, 5_000))?.worktrees ?? [];
      } catch (error) {
        alert(`Worktree markers are unavailable. ${safeText(error.message)}`);
      }
    };
    const writes = new Writes(snapshot.issues, { onChange: (message, kind) => {
      if (kind === 'notice') state.notice = message;
      else if (message) alert(message);
      show();
    } });
    const board = () => {
      const all = writes.issues();
      const issues = filtered(all, state.assignee);
      const label = assignees(all, jira.me.accountId).find(([id]) => id === state.assignee)?.[1] ?? state.assignee;
      const dispatched = Object.fromEntries(all.filter(issue => matchWorktrees(worktrees, issue.key).length)
        .map(issue => [issue.key, 'worktree']));
      return { issues, header: `${safeText(state.notice || state.header)}\n${issues.length} tickets · ${safeText(label)}`,
        alert: state.alert, marks: { ...dispatched, ...writes.marks() }, pending: writes.size };
    };
    const show = () => {
      if (!open || open.closed) return;
      const display = board();
      open.update(display);
      shown = display.alert;
    };
    // Keys with a comment in flight, so a second comment can't reuse the draft before the first is sent.
    const sending = new Set();
    let failure;
    try {
      await loadWorktrees();
      while (true) {
        const { issues, ...display } = board();
        shown = display.alert;
        const action = await browse(issues, { ...state, ...display }, {
          onView: view => { Object.assign(state, view); remember(); }, onOpen: view => { open = view; },
        });
        open = null;
        state.notice = '';
        // Alerts only grow by appending, so keep the ones that arrived after the board last showed them.
        state.alert = state.alert.startsWith(shown) ? state.alert.slice(shown.length).trim() : state.alert;
        if (!action) break;
        state = { ...state, ...action };
        try {
          if (action.action === 'a') {
            const selected = await choose('Assignee', assignees(writes.issues(), jira.me.accountId));
            if (selected) {
              state.assignee = selected;
              remember();
            }
            continue;
          }
          if (action.action === 'r') {
            state.notice = 'Refreshing the board and active sprint...';
            writes.run(async () => {
              // Loaded first, so the redraw from either outcome below shows the new markers.
              await loadWorktrees();
              try {
                snapshot = await jira.snapshot();
                state.header = snapshot.state;
                state.notice = '';
                writes.replace(snapshot.issues);
              } catch (error) {
                state.notice = '';
                writes.onChange(`Refresh failed. ${safeText(error.message)}`);
              }
            });
            continue;
          }
          const key = action.selected;
          const current = board().issues;
          if (!key || !current.some(i => i.key === key)) continue;
          if (action.action === 'd') {
            const title = current.find(i => i.key === key)?.fields?.summary;
            // An existing worktree starts no new work, so it needs no scope check.
            if (await herdr.openWorktree(key, origin.focused_pane_cwd, title)) break;
            process.stderr.write(`${key}: checking scope and starting peon...\n`);
            try {
              await jira.assertScope(key);
              const { branch } = await herdr.dispatch(key, origin, {
                cwd: origin.focused_pane_cwd, site: config.site, project: config.project, title,
              });
              state.notice = `${key}: peon started in ${branch} (Herdr worktree). Plan approval is still required.`;
            } finally {
              await loadWorktrees();
            }
            continue;
          }
          if (action.action === 'o') {
            // run() treats exit code 1 as an fzf cancel, but for open it means failure.
            const { code } = await run('open', [`${config.site}/browse/${encodeURIComponent(key)}`]);
            if (code !== 0) throw new Error(`${key}: could not open the ticket in your browser.`);
            state.notice = `${key}: opened in your browser.`;
            continue;
          }
          // Every Jira edit starts from one menu, so navigation letters can't trigger a write.
          // Confirmed edits show at once and run in the background; see lib/writes.mjs for rollback.
          const edit = action.action === 'e' ? await choose(`${key}: edit`, [['ticket', 'Ticket: story points'], ['comment', 'Comment'], ['status', 'Status']]) : null;
          const read = () => jira.issue(key);
          if (edit === 'status') {
            process.stderr.write(`${key}: loading available transitions...\n`);
            // Queued behind pending writes, so the list starts from the status Jira holds after them.
            const transitions = await writes.run(() => jira.transitions(key));
            const selected = await choose(`${key}: choose a workflow transition`, transitions.map(t => [t.id, `${t.name} -> ${t.to?.name ?? t.name}`]));
            const transition = transitions.find(t => t.id === selected);
            if (transition && await confirm(`${key}: submit status change?`, transition.name, dir)) {
              writes.enqueue({ key, label: 'status change', patch: { status: transition.to ?? { name: transition.name } },
                write: () => jira.transition(key, transition), read });
              state.notice = `${key}: status change sent.`;
            }
          } else if (edit === 'ticket') {
            const selected = await choose(`${key}: story points`, POINTS.map(p => [String(p), String(p)]));
            if (selected !== null && await confirm(`${key}: submit story points?`, `${key}: story points -> ${selected}`, dir)) {
              const points = Number(selected);
              writes.enqueue({ key, label: 'story points change', patch: { points }, write: () => jira.points(key, points), read });
              state.notice = `${key}: story points change sent.`;
            }
          } else if (edit === 'comment') {
            if (sending.has(key)) throw new Error(`${key}: a comment is still sending. Try again when it finishes.`);
            const body = await editComment(key, dir);
            if (await confirm(`${key}: submit comment?`, body, dir)) {
              sending.add(key);
              writes.enqueue({ key, label: 'comment', write: () => jira.comment(key, body),
                hint: 'Your draft is retained until you close the board.',
                onSuccess: () => rm(join(dir, `${key}.draft`), { force: true }) }).finally(() => sending.delete(key));
              state.notice = `${key}: comment sent.`;
            } else state.notice = `${key}: comment cancelled. Draft retained until you close the browser.`;
          }
        } catch (error) {
          alert(safeText(error.message));
        }
      }
    } catch (error) {
      failure = error;
    }
    if (writes.size) process.stderr.write(`Waiting for ${writes.size} Jira update${writes.size === 1 ? '' : 's'} to finish...\n`);
    await writes.idle();
    // Results that arrive after the board closes, or after a board failure, have nowhere else to show.
    const unseen = [failure && safeText(failure.message), state.alert].filter(Boolean).join('  ');
    if (unseen) throw new Error(unseen);
  } finally {
    process.removeListener('SIGINT', signal);
    process.removeListener('SIGTERM', signal);
    await saving;
    await cleanup();
  }
}
main().catch(async error => {
  process.stderr.write(`${safeText(error.message)}\n`);
  if (process.env.JIRA_BOARD_ORIGIN_JSON && process.stdin.isTTY) {
    const input = createInterface({ input: process.stdin, output: process.stderr });
    try { await input.question('Press Enter to close.'); } finally { input.close(); }
  }
  process.exitCode = 1;
});
