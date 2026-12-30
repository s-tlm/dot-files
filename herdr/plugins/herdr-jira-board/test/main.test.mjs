import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { settings as jiraSettings } from './fixtures.mjs';
const exec = promisify(execFile);
const entry = fileURLToPath(new URL('../bin/herdr-jira-board.mjs', import.meta.url));
const browse = action => `query\n${action}\nDATA-1\tTicket\n`;
const choice = id => `${id}\tChoice\n`;

for (const scenario of [
  { name: 'open captures the origin before opening without reading credentials', command: 'open', answers: [], writes: [] },
  { name: 'auth validates credentials and metadata without OAuth or fzf', command: 'auth', answers: [], writes: [] },
  { name: 'check reads the snapshot without opening the browser', command: 'check', answers: [], writes: [] },
  { name: 'missing credentials fail without OAuth, browser or network setup', command: 'auth', fail: 'credentials', answers: [], writes: [], expectedError: /Missing configuration/ },
  { name: 'cancelled comment retains its draft without writing', action: 'e', answers: ['comment', 'cancel'], writes: [] },
  { name: 'uncertain comment retains its draft without retrying and reports at exit', action: 'e', answers: ['comment', 'submit'], fail: 'comment', writes: ['comment'],
    expectedError: /DATA-1: comment may not have applied, and the board couldn't check\. Check Jira before repeating it\. Write outcome is uncertain\. Check Jira\. Your draft is retained/ },
  { name: 'cancelled status does not transition', action: 'e', answers: ['status', '21', 'cancel'], writes: [] },
  { name: 'cancelled points do not update', action: 'e', answers: ['ticket', '3', 'cancel'], writes: [] },
  { name: 'read-back failure keeps the accepted status and reports it at exit', action: 'e', answers: ['status', '21', 'submit'], fail: 'readback', writes: ['transition'],
    expectedError: /DATA-1: status change was accepted, but the board couldn't read it back\. Check Jira before repeating it\./ },
  { name: 'a confirmed status shows at once and settles in the open board', action: 'e', answers: ['status', '21', 'submit'], live: true, writes: ['transition'] },
  { name: 'a confirmed comment deletes its draft only after Jira accepts it', action: 'e', answers: ['comment', 'submit'], live: true, writes: ['comment'] },
  { name: 'a rejected comment retains its draft and reports at exit', action: 'e', answers: ['comment', 'submit'], fail: 'commentRejected', writes: ['comment'],
    expectedError: /DATA-1: comment failed\. Jira HTTP 403: Access denied\. Your draft is retained/ },
  { name: 'a rollback that lands while the board is closing still shows on the next board', fail: 'points', closeDelay: 200, writes: ['points'],
    queue: [browse('e'), choice('ticket'), choice('3'), choice('submit'), browse('a'), choice('all'), null],
    savedView: { sort: 'created', previewHidden: false, assignee: 'all' } },
  { name: 'a board failure still waits for pending writes and reports them', fail: 'points', writes: ['points'],
    queue: [browse('e'), choice('ticket'), choice('3'), choice('submit'), 'THROW'], expectedError: /Board broke.*DATA-1: story points change failed/ },
  { name: 'transitions load after pending writes finish', slowPoints: true, writes: ['points', 'transition'],
    queue: [browse('e'), choice('ticket'), choice('3'), choice('submit'), browse('e'), choice('status'), choice('21'), choice('submit'), null] },
  { name: 'a failed background refresh reports at exit', action: 'r', answers: [], fail: 'refresh', writes: [], expectedError: /Refresh failed\. Read failed/ },
  { name: 'cancelled edit menu writes nothing', action: 'e', answers: [], writes: [] },
  { name: 'confirmed points update through the edit menu', action: 'e', answers: ['ticket', '3', 'submit'], writes: ['points'] },
  { name: 'a saved view restores the preview, sort and assignee but not the query or selection', action: 'r', answers: [], writes: [],
    view: { sort: 'name', previewHidden: true, assignee: 'unassigned', query: 'old', selected: 'DATA-2' } },
  { name: 'choosing an assignee saves the view', action: 'a', answers: ['unassigned'], writes: [], savedView: { sort: 'created', previewHidden: false, assignee: 'unassigned' } },
  { name: 'dispatch uses the originating directory without a picker and rechecks scope', action: 'd', answers: [], branch: 'feat/data-1-dispatch', writes: ['dispatch'] },
  { name: 'worktree dispatch reports its Herdr branch', action: 'd', answers: [], branch: 'feat/data-1', writes: ['dispatch'] },
  { name: 'stale ticket cannot dispatch', action: 'd', answers: [], fail: 'scope', writes: [] },
  { name: 'o opens the highlighted ticket in the browser without writing', action: 'o', answers: [], writes: [] },
  { name: 'a failed browser launch shows an alert', action: 'o', answers: [], fail: 'browser', writes: [] },
  { name: 'a ticket with a worktree is marked on the first board', action: 'a', answers: ['all'], writes: [], worktreeLists: [[{ branch: 'feat/data-1' }]],
    marks: [{ 'DATA-1': 'worktree' }, { 'DATA-1': 'worktree' }], savedView: { sort: 'created', previewHidden: false, assignee: 'all' } },
  { name: 'a pending write outranks the worktree mark', slowPoints: true, writes: ['points'], worktreeLists: [[{ branch: 'feat/data-1' }]],
    marks: [{ 'DATA-1': 'worktree' }, { 'DATA-1': 'pending' }], queue: [browse('e'), choice('ticket'), choice('3'), choice('submit'), null] },
  { name: 'd on a ticket with a worktree opens it and closes the board', action: 'd', answers: [], writes: [], opened: true, closes: true,
    worktreeLists: [[{ branch: 'feat/data-1' }]] },
  { name: 'd on a ticket with a worktree still waits for a pending write', slowPoints: true, writes: ['points'], opened: true,
    queue: [browse('e'), choice('ticket'), choice('3'), choice('submit'), browse('d')] },
  { name: 'a worktree that cannot open shows an alert and starts nothing', action: 'd', answers: [], fail: 'openWorktree', writes: [] },
  { name: 'a failed worktree list shows an alert and still opens the board', action: 'o', answers: [], writes: [], worktreeLists: ['THROW'] },
  { name: 'r reloads the worktree markers into the open board', action: 'r', answers: [], stays: true, writes: [],
    worktreeLists: [[], [{ branch: 'feat/data-1' }]] },
  { name: 'a successful dispatch reloads the worktree markers', action: 'd', answers: [], branch: 'feat/data-1', writes: ['dispatch'],
    worktreeLists: [[], [{ branch: 'feat/data-1' }]], marks: [{}, { 'DATA-1': 'worktree' }] },
  { name: 'a failed dispatch reloads the worktree markers', action: 'd', answers: [], fail: 'dispatch', writes: ['dispatch'],
    worktreeLists: [[], [{ branch: 'feat/data-1' }]], marks: [{}, { 'DATA-1': 'worktree' }] },
  { name: 'a failed reload keeps the previous worktree markers', action: 'd', answers: [], fail: 'reload', branch: 'feat/data-1', writes: ['dispatch'],
    worktreeLists: [[{ branch: 'feat/data-2' }], 'THROW'], marks: [{ 'DATA-2': 'worktree' }, { 'DATA-2': 'worktree' }] },
]) test(`controller: ${scenario.name}`, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'jira-controller-test-'));
  const log = join(dir, 'events.jsonl');
  const settings = { ...scenario, queue: scenario.queue ?? (scenario.command ? [] : [browse(scenario.action), ...scenario.answers.map(choice), null]) };
  const common = `import {appendFileSync,readFileSync,writeFileSync,readdirSync,existsSync} from 'node:fs';
    import {join} from 'node:path';
    const config=JSON.parse(process.env.JIRA_TEST_SETTINGS);
    const event=(name,value)=>appendFileSync(process.env.JIRA_TEST_LOG,JSON.stringify({name,value})+'\\n');
    const nextAnswer=()=>{
      const counter=join(process.env.TMPDIR,'count');
      const index=existsSync(counter)?Number(readFileSync(counter,'utf8')):0;
      writeFileSync(counter,String(index+1));
      return config.queue[index];
    };`;
  const modules = {
    'board.mjs': `${common}
      const readDrafts=()=>readdirSync(process.env.TMPDIR).filter(x=>x.startsWith('herdr-jira-board-')).flatMap(x=>{
        const dir=join(process.env.TMPDIR,x);
        return readdirSync(dir).filter(x=>x.endsWith('.draft')).map(x=>readFileSync(join(dir,x),'utf8'));
      });
      export async function browse(issues,state,options={}){
        event('board',{issues,state,drafts:readDrafts()});
        const answer=nextAnswer();
        if(answer==='THROW')throw Error('Board broke');
        // Stands in for pi-tui's close delay, when the view is already disposed.
        if(config.closeDelay)await new Promise(resolve=>setTimeout(resolve,config.closeDelay));
        // The final board stays open until the background write settles in place.
        if((config.live||config.stays)&&answer==null)await new Promise(resolve=>{
          options.onOpen?.({update(value){event('update',{...value,drafts:readDrafts()});if(!value.pending)resolve()}});
          setTimeout(resolve,3000);
        });
        if(answer==null)return null;
        const [query,action,line]=answer.trimEnd().split('\\n');
        return {query,action,selected:line?.split('\\t')[0],sort:'created'};
      }`,
    'credentials.mjs': `${common} export async function loadCredentials(){event('credentials');if(config.fail==='credentials')throw Error('Missing configuration');return {email:'test@example.invalid',token:'test-only',...${JSON.stringify(jiraSettings)}}}`,
    'jira.mjs': `${common}
      export class Jira {
        constructor(config){event('jira',config)}
        me={accountId:'me'};
        async init(){event('init');return this}
        snapshots=0;
        async snapshot(){if(this.snapshots++>0&&config.fail==='refresh')throw Error('Read failed');return {state:'Sprint',issues:[{key:'DATA-2',fields:{summary:'Other'}},{key:'DATA-1',fields:{summary:'Ticket'}}]}}
        async scope(){event('scope');return {sprint:{name:'Sprint'}}}
        async transitions(){event('transitions');return [{id:'21',name:'Start',to:{name:'In Progress'}}]}
        async assertScope(key){event('scope',key);if(config.fail==='scope')throw Error('Ticket left the active scope')}
        async transition(key,transition){event('transition',transition.id)}
        async issue(key){event('issue',key);if(config.fail==='readback')throw Error('Read failed');return {key,fields:{summary:'Ticket',status:{name:'In Progress'}}}}
        async points(){if(config.slowPoints)await new Promise(resolve=>setTimeout(resolve,200));event('points');if(config.fail==='points')throw Error('Jira HTTP 400: Request rejected.')}
        async comment(){event('comment');if(config.fail==='comment')throw Object.assign(Error('Write outcome is uncertain. Check Jira.'),{uncertain:true});if(config.fail==='commentRejected')throw Error('Jira HTTP 403: Access denied.')}
      }`,
    'herdr.mjs': `${common}
      export const captureOrigin=(env=process.env)=>JSON.parse(env.HERDR_PLUGIN_CONTEXT_JSON);
      export const matchWorktrees=(list,key)=>(list??[]).filter(w=>w.branch.includes(key.toLowerCase()));
      export class Herdr {
        lists=0;
        async worktrees(cwd,timeout){
          event('worktrees',{cwd,timeout});
          const index=this.lists++;
          // A slow reload exposes a redraw that doesn't wait for it.
          if(index)await new Promise(resolve=>setTimeout(resolve,50));
          const lists=config.worktreeLists;
          if(!lists)return null;
          const list=lists[Math.min(index,lists.length-1)];
          if(list==='THROW')throw Error('Git broke');
          return {source:{},worktrees:list};
        }
        async openWorktree(key,cwd,title){
          event('openWorktree',{key,cwd,title});
          if(config.fail==='openWorktree')throw Error('Cannot choose a worktree');
          return config.opened?{key,path:cwd,branch:'feat/data-1',workspace_id:'w2'}:null;
        }
        async open(origin){event('open',origin)}
        async dispatch(key,origin,{cwd,site,project,...rest}){event('dispatch',{key,origin,cwd,site,project,rest});if(config.fail==='dispatch')throw Error('Dispatch failed');return {branch:config.branch}}
      }`,
  };
  const loader = join(dir, 'loader.mjs');
  await writeFile(loader, `const modules=${JSON.stringify(modules)};
    export async function load(url,context,next){
      const name=url.split('/').at(-1);
      if(url.includes('/lib/')&&modules[name])return {format:'module',source:modules[name],shortCircuit:true};
      return next(url,context);
    }`);
  const setup = join(dir, 'setup.mjs');
  await writeFile(setup, `import {register} from 'node:module'; register(${JSON.stringify(new URL(`file://${loader}`).href)},import.meta.url);`);
  const fzf = join(dir, 'fzf');
  await writeFile(fzf, `#!${process.execPath}
    import fs from 'node:fs'; import path from 'node:path';
    const config=JSON.parse(process.env.JIRA_TEST_SETTINGS);
    const counter=path.join(process.env.TMPDIR,'count');
    const count=fs.existsSync(counter)?Number(fs.readFileSync(counter,'utf8')):0;
    fs.writeFileSync(counter,String(count+1));
    const drafts=fs.readdirSync(process.env.TMPDIR).filter(x=>x.startsWith('herdr-jira-board-')).flatMap(x=>{
      const dir=path.join(process.env.TMPDIR,x);
      return fs.readdirSync(dir).filter(x=>x.endsWith('.draft')).map(x=>fs.readFileSync(path.join(dir,x),'utf8'));
    });
    fs.appendFileSync(process.env.JIRA_TEST_LOG,JSON.stringify({name:'fzf',value:{args:process.argv.slice(2),drafts}})+'\\n');
    const answer=config.queue[count];
    if(answer==null)process.exit(130);
    process.stdout.write(answer);
  `, { mode: 0o700 });
  await writeFile(join(dir, 'open'), `#!${process.execPath}
    import fs from 'node:fs';
    fs.appendFileSync(process.env.JIRA_TEST_LOG,JSON.stringify({name:'browser',value:process.argv.slice(2)})+'\\n');
    if(JSON.parse(process.env.JIRA_TEST_SETTINGS).fail==='browser')process.exit(1);
  `, { mode: 0o700 });
  await writeFile(join(dir, 'package.json'), '{"type":"module"}');
  const editor = join(dir, 'editor');
  await writeFile(editor, `#!${process.execPath}\nimport {writeFileSync} from 'node:fs'; writeFileSync(process.argv[2],'First line\\nSecond line\\n');`, { mode: 0o700 });
  if (scenario.view) {
    await mkdir(join(dir, 'state', 'herdr-jira-board'), { recursive: true });
    await writeFile(join(dir, 'state', 'herdr-jira-board', 'view.json'), JSON.stringify(scenario.view));
  }
  const origin = { workspace_id: 'w1', focused_pane_id: 'w1:p1', tab_id: 'w1:t1', focused_pane_cwd: dir };
  try {
    const result = await exec(process.execPath, ['--import', setup, entry, ...(scenario.command ? [scenario.command] : [])], { timeout: 10000, env: {
      ...process.env, TMPDIR: dir, XDG_STATE_HOME: join(dir, 'state'), PATH: `${dir}:${process.env.PATH}`, VISUAL: editor,
      HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify(origin), JIRA_BOARD_ORIGIN_JSON: '',
      JIRA_TEST_LOG: log, JIRA_TEST_SETTINGS: JSON.stringify(settings),
    } }).then(value => {
      assert.ok(!scenario.expectedError, 'The command should fail');
      return value;
    }, error => {
      if (!scenario.expectedError) throw error;
      assert.match(error.stderr, scenario.expectedError);
      return { stdout: '', stderr: error.stderr };
    });
    const events = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.deepEqual(events.filter(e => ['comment', 'transition', 'points', 'dispatch'].includes(e.name)).map(e => e.name), scenario.writes);
    if (scenario.command) {
      assert.equal(events.filter(e => e.name === 'credentials').length, scenario.command === 'open' ? 0 : 1);
      assert.equal(events.filter(e => e.name === 'fzf').length, 0);
      if (scenario.command === 'open') {
        assert.deepEqual(events, [{ name: 'open', value: origin }]);
        assert.ok(!(await readdir(dir)).some(x => x.startsWith('herdr-jira-board-')));
        return;
      }
      assert.doesNotMatch(result.stderr, /OAuth|browser may open/i);
      if (!scenario.expectedError) assert.match(result.stdout, scenario.command === 'auth' ? /credential verified/ : /2 scoped tickets/);
      assert.ok(!(await readdir(dir)).some(x => x.startsWith('herdr-jira-board-')));
      return;
    }
    const lastBrowser = events.filter(e => e.name === 'board').at(-1).value;
    // A board that closes on its first action never gets the query or selection back.
    if (!scenario.closes) {
      assert.equal(lastBrowser.state.query, 'query');
      assert.equal(lastBrowser.state.selected, 'DATA-1');
      assert.equal(lastBrowser.state.sort, 'created');
    }
    assert.deepEqual(lastBrowser.issues.map(issue => issue.key), ['DATA-2', 'DATA-1']);
    assert.doesNotMatch(lastBrowser.state.header, /\/:search|a:assignee|Shift\+arrows/);
    if (scenario.answers?.[0] === 'comment') assert.deepEqual(lastBrowser.drafts, ['First line\nSecond line\n']);
    if (scenario.closeDelay) {
      const boards = events.filter(e => e.name === 'board').map(e => e.value);
      assert.equal(boards.length, 3);
      assert.equal(boards[1].issues.find(i => i.key === 'DATA-1').fields.points, 3, 'the change shows before Jira answers');
      assert.equal(boards[2].issues.find(i => i.key === 'DATA-1').fields.points, undefined, 'the rejected change is rolled back');
      assert.match(boards[2].state.alert, /DATA-1: story points change failed, so the board shows the previous value\. Jira HTTP 400/);
    }
    if (scenario.slowPoints && scenario.writes.includes('transition')) assert.ok(events.findIndex(e => e.name === 'points') < events.findIndex(e => e.name === 'transitions'));
    if (scenario.live && scenario.answers?.[0] === 'comment') {
      assert.deepEqual([lastBrowser.state.marks, lastBrowser.state.pending], [{ 'DATA-1': 'pending' }, 1]);
      const settled = events.filter(e => e.name === 'update').at(-1).value;
      assert.deepEqual([settled.marks, settled.pending, settled.drafts], [{}, 0, []]);
      assert.match(settled.header, /DATA-1: comment confirmed\./);
    } else if (scenario.live) {
      assert.equal(lastBrowser.issues.find(i => i.key === 'DATA-1').fields.status.name, 'In Progress', 'the change shows before Jira answers');
      assert.deepEqual([lastBrowser.state.marks, lastBrowser.state.pending], [{ 'DATA-1': 'pending' }, 1]);
      assert.match(lastBrowser.state.header, /DATA-1: status change sent\./);
      const settled = events.filter(e => e.name === 'update').at(-1).value;
      assert.deepEqual([settled.marks, settled.pending, settled.alert], [{}, 0, '']);
      assert.match(settled.header, /DATA-1: status change confirmed\./);
      assert.deepEqual(events.filter(e => ['transition', 'issue'].includes(e.name)).map(e => [e.name, e.value]), [['transition', '21'], ['issue', 'DATA-1']]);
    }
    const boards = events.filter(e => e.name === 'board').map(e => e.value);
    for (const event of events.filter(e => e.name === 'worktrees')) assert.deepEqual(event.value, { cwd: dir, timeout: 5000 });
    if (scenario.marks) assert.deepEqual(boards.map(board => board.state.marks), scenario.marks);
    if (scenario.opened) {
      assert.deepEqual(events.filter(e => e.name === 'openWorktree').map(e => e.value), [{ key: 'DATA-1', cwd: dir, title: 'Ticket' }]);
      assert.equal(events.filter(e => e.name === 'scope').length, 0);
    }
    if (scenario.closes) {
      assert.equal(boards.length, 1);
      assert.deepEqual(boards[0].state.marks, { 'DATA-1': 'worktree' });
    }
    if (scenario.opened && scenario.slowPoints) {
      assert.equal(boards.length, 2);
      assert.match(result.stderr, /Waiting for 1 Jira update to finish/);
      assert.ok(events.some(e => e.name === 'points'));
    }
    if (scenario.fail === 'openWorktree') {
      assert.equal(boards.length, 2);
      assert.equal(lastBrowser.state.alert, 'Cannot choose a worktree');
      assert.equal(events.filter(e => e.name === 'scope').length, 0);
    }
    if (scenario.fail === 'dispatch') assert.equal(lastBrowser.state.alert, 'Dispatch failed');
    if (scenario.worktreeLists?.includes('THROW')) {
      assert.equal(boards.filter(board => board.state.alert === 'Worktree markers are unavailable. Git broke').length, 1);
    }
    if (scenario.stays) {
      assert.deepEqual(boards.map(board => board.state.marks), [{}, {}]);
      assert.deepEqual(events.filter(e => e.name === 'update').at(-1).value.marks, { 'DATA-1': 'worktree' });
    }
    if (scenario.fail === 'scope') assert.ok(lastBrowser.state.alert.includes('left the active scope'));
    if (scenario.fail === 'browser') assert.ok(lastBrowser.state.alert.includes('DATA-1: could not open the ticket in your browser.'));
    assert.deepEqual(events.filter(e => e.name === 'browser').map(e => e.value),
      scenario.action === 'o' ? [[`${jiraSettings.site}/browse/DATA-1`]] : []);
    if (scenario.action === 'o' && !scenario.fail) assert.ok(lastBrowser.state.header.includes('DATA-1: opened in your browser.'));
    if (!scenario.fail) assert.equal(lastBrowser.state.alert, '');
    if (scenario.branch) assert.ok(lastBrowser.state.header.includes(`${scenario.branch} (Herdr worktree)`));
    if (scenario.action === 'd') assert.equal(events.filter(event => event.name === 'fzf').length, 0);
    if (scenario.view) {
      const first = events.find(e => e.name === 'board').value.state;
      assert.deepEqual([first.sort, first.previewHidden, first.assignee, first.query, first.selected], ['name', true, 'unassigned', '', undefined]);
    }
    const saved = await readFile(join(dir, 'state', 'herdr-jira-board', 'view.json'), 'utf8').then(JSON.parse, () => null);
    if (scenario.savedView) assert.deepEqual(saved, scenario.savedView);
    else if (!scenario.view) assert.equal(saved, null, 'no view change, no file');
    if (scenario.writes.includes('dispatch')) {
      const index = events.findIndex(e => e.name === 'dispatch');
      assert.equal(events[index - 1].name, 'scope');
      assert.deepEqual(events[index].value, { key: 'DATA-1', origin, cwd: dir, site: jiraSettings.site, project: jiraSettings.project, rest: { title: 'Ticket' } });
    }
    assert.equal(events.filter(e => e.name === 'credentials').length, 1);
    assert.deepEqual(events.filter(e => e.name === 'jira').map(e => e.value), [{ email: 'test@example.invalid', token: 'test-only', ...jiraSettings }]);
    assert.equal(events.filter(e => e.name === 'init').length, 1);
    assert.ok(!(await readdir(dir)).some(x => x.startsWith('herdr-jira-board-')));
  } finally { await rm(dir, { recursive: true, force: true }); }
});
