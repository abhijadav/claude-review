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

// Requirement checks
const { available } = require('../src/requirements');
const { hasHooks } = require('../src/hooks-config');
assert.ok(available('git') && available('node'));
assert.ok(!available('no-such-program'));
assert.ok(hasHooks(root) && !hasHooks(tmp));

fs.rmSync(tmp, { recursive: true, force: true });
console.log('All tests passed');
