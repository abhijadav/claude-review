const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'review-test-'));
process.env.CLAUDE_REVIEW_HOME = path.join(tmp, 'store');
const { Store } = require('../src/core');
const { installHooks } = require('../src/hooks-config');

const root = path.join(tmp, 'my project');
fs.mkdirSync(root);
const put = (f, s) => fs.writeFileSync(path.join(root, f), s);
const get = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const has = (f) => fs.existsSync(path.join(root, f));
const names = (s) => s.changes().map((c) => `${c.status} ${c.path}`);

const original = 'one\r\ntwo\r\nthree\r\nfour\r\nfive\r\nsix';
put('a.txt', original);
put('gone.txt', 'bye\n');
put('.gitignore', 'secret.env\n');
const s = new Store(root);
s.onPrompt();
assert.deepStrictEqual(names(s), []);

// Agent edits
put('a.txt', 'ONE\r\ntwo\r\nthree\r\nfour\r\nfive\r\nsix\r\nseven');
put('new ü.txt', 'hello\n');
put('secret.env', 'x');
fs.rmSync(path.join(root, 'gone.txt'));
s.onTool();
assert.deepStrictEqual(names(s), ['M a.txt', 'D gone.txt', 'A new ü.txt']);

// Per block: accept the first, reject the second
assert.strictEqual(s.hunks('a.txt').length, 2);
const [first, second] = s.hunks('a.txt');
s.acceptHunk('a.txt', first);
assert.strictEqual(s.hunks('a.txt').length, 1);
s.rejectHunk('a.txt', s.hunks('a.txt')[0]);
assert.strictEqual(get('a.txt'), 'ONE\r\ntwo\r\nthree\r\nfour\r\nfive\r\nsix');
assert.throws(() => s.rejectHunk('a.txt', second), /changed since/);

// Per file
s.reject('gone.txt');
assert.strictEqual(get('gone.txt'), 'bye\n');
s.reject('new ü.txt');
assert.ok(!has('new ü.txt'));
assert.deepStrictEqual(names(s), []);

// Your edits between prompts are absorbed; unreviewed agent edits stay
put('a.txt', 'agent\n');
s.onTool();
put('gone.txt', 'my own edit\n');
s.onPrompt();
assert.deepStrictEqual(names(s), ['M a.txt']);
s.accept('a.txt');
assert.deepStrictEqual(names(s), []);
assert.strictEqual(get('a.txt'), 'agent\n');

// Block actions on a new file
put('n.txt', 'x\ny\n');
s.rejectHunk('n.txt', s.hunks('n.txt')[0]);
assert.ok(!has('n.txt'));
put('n.txt', 'x\n');
s.acceptHunk('n.txt', s.hunks('n.txt')[0]);
assert.deepStrictEqual(names(s), []);

// Hooks: merged once, existing settings kept, script runs silently
fs.mkdirSync(path.join(root, '.claude'));
put('.claude/settings.local.json', '{"permissions":{"allow":["x"]}}');
installHooks(root);
installHooks(root);
const settings = JSON.parse(get('.claude/settings.local.json'));
assert.deepStrictEqual(settings.permissions.allow, ['x']);
assert.strictEqual(settings.hooks.PostToolUse.length, 1);
const out = execFileSync('node', [path.join(process.env.CLAUDE_REVIEW_HOME, 'bin', 'hook.js')], {
  input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: root }),
  env: { ...process.env, CLAUDE_PROJECT_DIR: root },
});
assert.match(out.toString(), /rejected these changes[\s\S]*"n.txt" \(block at line/);
const prompt = () => execFileSync('node', [path.join(process.env.CLAUDE_REVIEW_HOME, 'bin', 'hook.js')], {
  input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: root }),
  env: { ...process.env, CLAUDE_PROJECT_DIR: root },
}).toString();
assert.strictEqual(prompt(), ''); // told only once
assert.ok(!has('../store/hook-errors.log') && !fs.existsSync(path.join(process.env.CLAUDE_REVIEW_HOME, 'hook-errors.log')));

// Undo a reject
s.acceptAll();
put('u.txt', 'new file\n');
put('a.txt', 'changed\n');
s.rejectFiles(['u.txt', 'a.txt']);
assert.ok(!has('u.txt') && get('a.txt') === 'agent\n');
const note = prompt();
assert.match(note, /"u.txt" \(whole file\): it was a new file and has been removed/);
assert.match(note, /"a.txt" \(whole file\): the file still exists/);
assert.deepStrictEqual(s.undoReject().files, ['u.txt', 'a.txt']);
assert.ok(get('u.txt') === 'new file\n' && get('a.txt') === 'changed\n');
assert.match(prompt(), /undid an earlier reject[\s\S]*"u.txt"/);
assert.deepStrictEqual(names(s), ['M a.txt', 'A u.txt']); // still waiting for review
s.reject('a.txt');
put('a.txt', 'typed after the reject\n');
assert.deepStrictEqual(s.undoReject().conflicts, ['a.txt']);
assert.strictEqual(get('a.txt'), 'typed after the reject\n');
s.undoReject(true);
assert.strictEqual(get('a.txt'), 'changed\n');
s.acceptAll();
put('a.txt', 'changed\nmore\n');
s.rejectHunk('a.txt', s.hunks('a.txt')[0]);
s.undoReject();
assert.strictEqual(get('a.txt'), 'changed\nmore\n');
assert.strictEqual(prompt(), ''); // undone before Claude heard of it

fs.rmSync(path.join(root, 'a.txt'));
s.reject('a.txt');
assert.match(prompt(), /"a.txt" \(whole file\): its deletion was rejected, so the file is back/);

// Secret files are skipped, and copies made by an older version are purged
const exclude = path.join(s.gitDir, 'info', 'exclude');
fs.writeFileSync(exclude, 'node_modules/\n.git/\n');
s.acceptAll();
put('.env', 'PASSWORD=hunter2\n');
put('.env.example', 'PASSWORD=\n');
s.acceptAll();
const sha = s.entry(s.baseline(), '.env').sha;
put('.env', 'PASSWORD=changed\n');
s.reject('.env'); // leaves a copy in the undo history too
const upgraded = new Store(root);
assert.strictEqual(upgraded.entry(upgraded.baseline(), '.env'), null);
assert.ok(upgraded.entry(upgraded.baseline(), '.env.example'));
assert.throws(() => upgraded.git(['cat-file', '-e', sha]));
put('.env', 'PASSWORD=again\n');
put('server.pem', 'key\n');
assert.deepStrictEqual(names(upgraded), []);
assert.strictEqual(get('.env'), 'PASSWORD=again\n');

// Removing hooks keeps other settings
const { removeHooks } = require('../src/hooks-config');
removeHooks(root);
assert.deepStrictEqual(JSON.parse(get('.claude/settings.local.json')), { permissions: { allow: ['x'] } });
installHooks(root);

// Reject never writes outside the project
const outside = path.join(tmp, 'outside');
fs.mkdirSync(outside);
fs.writeFileSync(path.join(outside, 'f.txt'), 'keep me');
put('link.txt', 'original');
fs.mkdirSync(path.join(root, 'dir'));
put('dir/f.txt', 'mine');
upgraded.acceptAll();
fs.rmSync(path.join(root, 'link.txt'));
fs.symlinkSync(path.join(outside, 'f.txt'), path.join(root, 'link.txt'));
upgraded.reject('link.txt');
assert.strictEqual(get('link.txt'), 'original');
fs.rmSync(path.join(root, 'dir'), { recursive: true });
fs.symlinkSync(outside, path.join(root, 'dir'));
assert.throws(() => upgraded.reject('dir/f.txt'), /leaves the project/);
assert.strictEqual(fs.readFileSync(path.join(outside, 'f.txt'), 'utf8'), 'keep me');
fs.rmSync(path.join(root, 'dir'));
upgraded.acceptAll();

// An empty nested repository does not break snapshots
execFileSync('git', ['init', '-q', path.join(root, 'nested repo')]);
put('nested repo/x', '1');
put('after.txt', '1');
assert.deepStrictEqual(names(upgraded), ['A after.txt']);

// Your edits are kept apart from Claude's
const room = path.join(tmp, 'separate');
fs.mkdirSync(room);
const w = (f, x) => fs.writeFileSync(path.join(room, f), x);
const r = (f) => fs.readFileSync(path.join(room, f), 'utf8');
const body = (o = {}) => Array.from({ length: 12 }, (_, i) => o[i] ?? `line ${i}`).join('\n') + '\n';
w('code.js', body());
w('mine.js', 'a\n');
const t = new Store(room);
const list = () => t.changes().map((c) => `${c.status} ${c.path}${c.mixed ? ' mixed' : ''}`);
const claude = (file, content, id = 'x') => { t.onPreTool('s1', id); w(file, content); t.onTool('s1', id); };

t.onPrompt('s1');
claude('code.js', body({ 1: 'claude 1' }));
w('mine.js', 'typed between tools\n');
claude('code.js', body({ 1: 'claude 1', 5: 'claude 5' }));
t.onStop('s1');
w('code.js', body({ 1: 'claude 1', 5: 'claude 5', 9: 'my 9' }));
w('notes.txt', 'my new file\n');
assert.deepStrictEqual(list(), ['M code.js']);
assert.strictEqual(t.hunks('code.js').length, 2);
t.rejectHunk('code.js', t.hunks('code.js')[0]);
assert.strictEqual(r('code.js'), body({ 5: 'claude 5', 9: 'my 9' }));
assert.deepStrictEqual(list(), ['M code.js']);
t.undoReject();
assert.strictEqual(r('code.js'), body({ 1: 'claude 1', 5: 'claude 5', 9: 'my 9' }));
assert.strictEqual(t.hunks('code.js').length, 2);
t.reject('code.js');
assert.strictEqual(r('code.js'), body({ 9: 'my 9' }));
assert.strictEqual(r('mine.js'), 'typed between tools\n');
assert.deepStrictEqual(list(), []);

// Same lines edited by both: kept visible and flagged
t.onPrompt('s1');
claude('code.js', body({ 3: 'claude 3', 9: 'my 9' }));
w('code.js', body({ 3: 'my version of 3', 9: 'my 9' }));
assert.deepStrictEqual(list(), ['M code.js mixed']);
t.acceptAll();

// A refresh while a tool is writing must not swallow its edit
t.onPreTool('s1', 'long');
w('mine.js', 'written by a running command\n');
assert.deepStrictEqual(list(), ['M mine.js']);
t.onTool('s1', 'long');
assert.deepStrictEqual(list(), ['M mine.js']);
t.acceptAll();

// Interrupted tool: no report after it, the edit stays up for review
t.onPreTool('s1', 'cut');
w('mine.js', 'half done\n');
t.onPrompt('s1');
assert.deepStrictEqual(list(), ['M mine.js']);
t.acceptAll();

// A session with old hooks (no report before tools) is never swallowed
t.onPrompt('old');
w('mine.js', 'from an old session\n');
assert.deepStrictEqual(list(), ['M mine.js']);
t.onTool('old', '');
t.onStop('old');
assert.deepStrictEqual(list(), ['M mine.js']);
t.acceptAll();

// Older hooks are detected and replaced once
const { hooksOutdated } = require('../src/hooks-config');
const conf = path.join(root, '.claude', 'settings.local.json');
const old = JSON.parse(fs.readFileSync(conf, 'utf8'));
delete old.hooks.PreToolUse;
fs.writeFileSync(conf, JSON.stringify(old));
assert.ok(hooksOutdated(root));
installHooks(root);
const fresh = JSON.parse(fs.readFileSync(conf, 'utf8'));
assert.ok(!hooksOutdated(root) && fresh.hooks.PreToolUse.length === 1 && fresh.hooks.PostToolUse.length === 1);
assert.deepStrictEqual(fresh.permissions.allow, ['x']);

// History by prompt
const past = path.join(tmp, 'history');
fs.mkdirSync(past);
const hw = (f, x) => fs.writeFileSync(path.join(past, f), x);
const hr = (f) => fs.readFileSync(path.join(past, f), 'utf8');
const hh = (f) => fs.existsSync(path.join(past, f));
hw('code.js', body());
hw('gone.js', 'bye\n');
const h = new Store(past);
const tool = (id, fn) => { h.onPreTool('s', id); fn(); h.onTool('s', id); };

h.onPrompt('s', 'first request\nmore detail');
tool('1', () => hw('code.js', body({ 1: 'first' })));
hw('code.js', body({ 1: 'first', 5: 'mine between' }));
tool('2', () => { hw('code.js', body({ 1: 'first', 5: 'mine between', 9: 'first again' })); hw('new.js', 'n\n'); fs.rmSync(path.join(past, 'gone.js')); });
h.onStop('s');
h.onPrompt('s', 'just a question');
h.onPrompt('s', 'second request');
tool('3', () => hw('code.js', body({ 1: 'first', 3: 'second', 5: 'mine between', 9: 'first again' })));
h.onStop('s');
let [latest, earlier] = h.prompts();
assert.deepStrictEqual(h.prompts().map((p) => p.title), ['second request', 'first request']);
assert.deepStrictEqual(earlier.files.map((f) => f.path).sort(), ['code.js', 'gone.js', 'new.js']);
h.acceptAll();

// Undo the older prompt: your edit and the later prompt stay
let result = h.undoPrompt(earlier.id);
assert.deepStrictEqual(result.skipped, []);
assert.strictEqual(hr('code.js'), body({ 3: 'second', 5: 'mine between' }));
assert.strictEqual(hr('gone.js'), 'bye\n');
assert.ok(!hh('new.js'));
assert.deepStrictEqual(h.changes(), []); // your action, not a change to review
assert.match(h.onPrompt('s', 'next'), /undo of the prompt "first request"/);
assert.ok(h.prompts().find((p) => p.id === earlier.id).files.every((f) => f.undone));
h.undoReject(); // the undo itself can be undone
assert.strictEqual(hr('code.js'), body({ 1: 'first', 3: 'second', 5: 'mine between', 9: 'first again' }));
assert.ok(hh('new.js') && !hh('gone.js'));
h.acceptAll();

// Overlapping later edits are never overwritten
hw('code.js', body({ 1: 'first', 3: 'rewritten by me', 5: 'mine between', 9: 'first again' }));
result = h.undoPrompt(latest.id);
assert.deepStrictEqual(result, { files: [], skipped: ['code.js'] });
assert.match(hr('code.js'), /rewritten by me/);
h.onPreTool('s', 'busy');
assert.throws(() => h.undoPrompt(latest.id), /running a tool/);
h.onTool('s', 'busy');

// Cleanup drops unused versions and keeps everything still needed
const trash = path.join(tmp, 'cleanup');
fs.mkdirSync(trash);
const c = new Store(trash);
const cw = (x) => fs.writeFileSync(path.join(trash, 'f.txt'), x);
const exists = (sha) => { try { c.git(['cat-file', '-e', sha]); return true; } catch { return false; } };
const shaOf = () => c.entry(c.snapshot(), 'f.txt').sha;
cw('start\n');
c.onPrompt('s', 'p');
c.onPreTool('s', '1'); cw('by claude\n'); c.onTool('s', '1'); c.onStop('s');
const inHistory = shaOf();
c.acceptAll();
c.onPreTool('s', '2');
cw('passing version nobody needs\n');
const unused = shaOf();
cw('to be rejected\n');
c.onTool('s', '2');
const rejected = shaOf();
c.reject('f.txt');
fs.writeFileSync(path.join(c.dir, 'edit.1.deadbeef'), 'x');
fs.utimesSync(path.join(c.dir, 'edit.1.deadbeef'), 0, 0);
// a store of a project deleted long ago, and one deleted recently
const abandoned = (name, age) => {
  const dir = path.join(process.env.CLAUDE_REVIEW_HOME, name);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'root'), path.join(tmp, 'no-such-project'));
  const t = new Date(Date.now() - age * 86400000);
  fs.utimesSync(path.join(dir, 'root'), t, t);
  return dir;
};
const stale = abandoned('a'.repeat(16), 100);
const recent = abandoned('b'.repeat(16), 5);
const report = c.cleanup({ force: true, expire: 'now' });
assert.ok(report.before > 0 && report.after > 0);
assert.ok(!exists(unused), 'unused version removed');
assert.ok(exists(inHistory) && exists(rejected), 'history and undo versions kept');
assert.ok(!fs.existsSync(path.join(c.dir, 'edit.1.deadbeef')));
assert.ok(!fs.existsSync(stale) && fs.existsSync(recent) && fs.existsSync(s.dir));
c.undoReject();
assert.strictEqual(fs.readFileSync(path.join(trash, 'f.txt'), 'utf8'), 'to be rejected\n');
assert.strictEqual(c.changes().length, 1);
assert.deepStrictEqual(c.undoPrompt(c.prompts()[0].id), { files: ['f.txt'], skipped: [] });
assert.strictEqual(fs.readFileSync(path.join(trash, 'f.txt'), 'utf8'), 'start\n');
assert.strictEqual(c.cleanup(), null); // not again the same day

// Requirement checks
const { available } = require('../src/requirements');
const { hasHooks } = require('../src/hooks-config');
assert.ok(available('git') && available('node'));
assert.ok(!available('no-such-program'));
assert.ok(hasHooks(root) && !hasHooks(tmp));

fs.rmSync(tmp, { recursive: true, force: true });
console.log('All tests passed');
