// Snapshot engine. Uses a private Git store in ~/.claude-review, so the
// project's own repository, commits and staging area are never touched.
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const BASE = 'refs/review/baseline'; // what "reject" restores
const AFTER = 'refs/review/after';   // state after the agent's last tool call
// Files likely to hold passwords or keys are never copied into the store.
const SECRETS = [
  '.env', '.env.*', '*.env', '!.env.example', '!.env.sample', '!.env.template',
  '*.pem', '*.key', '*.p12', '*.pfx', '*.jks', '*.keystore',
  'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519',
  '.npmrc', '.netrc', '.pgpass', '.htpasswd',
  'credentials.json', 'client_secret*.json', 'service-account*.json', 'serviceAccount*.json', '*firebase-adminsdk*.json',
];
const EXCLUDE = ['node_modules/', '.git/', ...SECRETS].join('\n') + '\n';

const HOME_DIR = process.env.CLAUDE_REVIEW_HOME || path.join(os.homedir(), '.claude-review');

class Store {
  constructor(root) {
    this.root = fs.realpathSync(root);
    if (this.root === fs.realpathSync(os.homedir()) || this.root === path.parse(this.root).root) {
      throw new Error('Open a project folder, not your home or root folder.');
    }
    const id = crypto.createHash('sha1').update(this.root).digest('hex').slice(0, 16);
    this.dir = path.join(HOME_DIR, id);
    this.gitDir = path.join(this.dir, 'git');
    this.init();
  }

  git(args, { index, input, allow = [0], magic = false } = {}) {
    const env = { ...process.env, GIT_DIR: this.gitDir, GIT_WORK_TREE: this.root, GIT_LITERAL_PATHSPECS: magic ? '0' : '1' };
    if (index) env.GIT_INDEX_FILE = index;
    try {
      return execFileSync('git', args, { cwd: this.root, env, input, maxBuffer: 512 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      if (allow.includes(e.status)) return e.stdout;
      throw e;
    }
  }

  init() {
    if (fs.existsSync(path.join(this.gitDir, 'HEAD'))) return this.applyExcludes();
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    execFileSync('git', ['init', '-q', '--bare', this.gitDir]);
    this.git(['config', 'core.bare', 'false']);
    this.git(['config', 'core.autocrlf', 'false']);
    fs.mkdirSync(path.join(this.gitDir, 'info'), { recursive: true });
    fs.writeFileSync(path.join(this.gitDir, 'info', 'exclude'), EXCLUDE);
    // Keep file bytes exactly as they are on disk.
    fs.writeFileSync(path.join(this.gitDir, 'info', 'attributes'), '* -text -filter -ident\n');
  }

  // A store made by an older version may already hold secret files: remove every copy.
  applyExcludes() {
    const file = path.join(this.gitDir, 'info', 'exclude');
    if (fs.readFileSync(file, 'utf8') === EXCLUDE) return;
    this.lock(() => {
      const next = this.tmp('exclude');
      fs.writeFileSync(next, EXCLUDE);
      const index = path.join(this.dir, 'work.idx');
      const journal = this.journal();
      const refs = [BASE, AFTER, ...journal.stack.map((r) => `refs/review/undo/${r.id}`)];
      const found = new Set();
      for (const ref of refs.filter((r) => this.ref(r))) {
        const scratch = this.tmp('purge');
        try {
          this.git(['read-tree', ref], { index: scratch });
          const secret = this.git(['ls-files', '-z', '-c', '-i', `--exclude-from=${next}`], { index: scratch })
            .toString().split('\0').filter(Boolean);
          if (!secret.length) continue;
          secret.forEach((f) => found.add(f));
          this.setRef(ref, this.withEntries(ref, secret.map((f) => [f, null])));
        } finally {
          fs.rmSync(scratch, { force: true });
        }
      }
      fs.rmSync(index, { force: true }); // rebuilt by the next snapshot
      journal.stack.forEach((r) => (r.files = r.files.filter((f) => !found.has(f.path))));
      journal.stack = journal.stack.filter((r) => {
        if (!r.files.length) this.dropRef(r.id);
        return r.files.length;
      });
      this.saveJournal(journal);
      this.git(['prune', '--expire=now']);
      fs.renameSync(next, file);
    });
  }

  tmp(name) {
    return path.join(this.dir, `${name}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`);
  }

  lock(fn) {
    const dir = path.join(this.dir, 'lock');
    const end = Date.now() + 20000;
    for (;;) {
      try { fs.mkdirSync(dir); break; } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        try { if (Date.now() - fs.statSync(dir).mtimeMs > 30000) fs.rmdirSync(dir); } catch {}
        if (Date.now() > end) throw new Error('Review store is busy, try again.');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
    }
    try { return fn(); } finally { fs.rmdirSync(dir); }
  }

  // Tree of the working folder as it is now.
  snapshot() {
    const saved = path.join(this.dir, 'work.idx');
    const index = this.tmp('work');
    if (fs.existsSync(saved)) fs.copyFileSync(saved, index);
    try {
      this.addAll(index);
      const tree = this.git(['write-tree'], { index }).toString().trim();
      fs.renameSync(index, saved);
      return tree;
    } finally {
      fs.rmSync(index, { force: true });
    }
  }

  // Git refuses a nested repository that has no commits, so leave such folders out.
  addAll(index) {
    const skip = [];
    for (;;) {
      try {
        return this.git(['add', '-A', '--', '.', ...skip.map((f) => `:(exclude,literal)${f}`)], { index, magic: true });
      } catch (e) {
        const nested = /'(.+?)\/' does not have a commit checked out/.exec(String(e.stderr))?.[1];
        if (!nested || skip.includes(nested)) throw e;
        skip.push(nested);
      }
    }
  }

  // Never write through a link that leads out of the project.
  safeTarget(file) {
    const target = this.abs(file);
    let dir = path.dirname(target);
    while (!fs.existsSync(dir)) dir = path.dirname(dir);
    const inside = path.relative(this.root, fs.realpathSync(dir));
    if (inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) {
      throw new Error(`${file} is now reached through a link that leaves the project; restore it by hand.`);
    }
    return target;
  }

  isLink(file) {
    try { return fs.lstatSync(this.abs(file)).isSymbolicLink(); } catch { return false; }
  }

  ref(name) {
    return this.git(['rev-parse', '-q', '--verify', name], { allow: [0, 1] }).toString().trim() || null;
  }

  setRef(name, tree) { this.git(['update-ref', name, tree]); }

  baseline() {
    let tree = this.ref(BASE);
    if (!tree) this.setRef(BASE, (tree = this.snapshot()));
    return tree;
  }

  diff(a, b, format) {
    return this.git(['diff-tree', '-r', '-z', '--no-renames', format, a, b]).toString().split('\0').filter(Boolean);
  }

  paths(a, b) { return this.diff(a, b, '--name-only'); }

  entry(tree, file) {
    const out = this.git(['ls-tree', '-z', tree, '--', file]).toString();
    if (!out) return null;
    const [mode, , sha] = out.slice(0, out.indexOf('\t')).split(' ');
    return { mode, sha };
  }

  // Copy of `tree` with the given paths taken from `source` (entry or null).
  withEntries(tree, entries) {
    const index = this.tmp('edit');
    try {
      this.git(['read-tree', tree], { index });
      for (const [file, e] of entries) {
        if (e) this.git(['update-index', '--add', '--replace', '--cacheinfo', `${e.mode},${e.sha},${file}`], { index });
        else this.git(['update-index', '--force-remove', '--', file], { index });
      }
      return this.git(['write-tree'], { index }).toString().trim();
    } finally {
      fs.rmSync(index, { force: true });
    }
  }

  // Before a new prompt: absorb your own edits into the baseline,
  // but keep files the agent changed that you have not reviewed yet.
  // Returns a note for Claude about rejects it has not heard of yet.
  onPrompt() {
    return this.lock(() => {
      const current = this.snapshot();
      const base = this.ref(BASE);
      const after = this.ref(AFTER);
      if (!base) this.setRef(BASE, current);
      else if (after) {
        const pending = this.paths(base, after);
        this.setRef(BASE, this.withEntries(current, pending.map((f) => [f, this.entry(base, f)])));
      }
      this.setRef(AFTER, current);
      return this.takeNotice();
    });
  }

  onTool() {
    this.lock(() => {
      this.baseline();
      this.setRef(AFTER, this.snapshot());
    });
  }

  changes() {
    return this.lock(() => {
      const base = this.baseline();
      const current = this.snapshot();
      const status = this.diff(base, current, '--name-status');
      const counts = new Map(this.diff(base, current, '--numstat').map((line) => {
        const [added, removed, ...file] = line.split('\t');
        return [file.join('\t'), { added: Number(added) || 0, removed: Number(removed) || 0, binary: added === '-' }];
      }));
      const list = [];
      for (let i = 0; i < status.length; i += 2) {
        list.push({ path: status[i + 1], status: status[i], ...counts.get(status[i + 1]) });
      }
      return list;
    });
  }

  abs(file) { return path.join(this.root, file); }

  read(file) {
    try { return fs.readFileSync(this.abs(file)); } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  }

  baseContent(file) {
    const e = this.entry(this.baseline(), file);
    return e && e.mode !== '160000' ? this.git(['cat-file', 'blob', e.sha]) : null;
  }

  accept(file) {
    this.lock(() => {
      const current = this.snapshot();
      this.setRef(BASE, this.withEntries(this.baseline(), [[file, this.entry(current, file)]]));
    });
  }

  acceptAll() {
    this.lock(() => {
      const current = this.snapshot();
      this.setRef(BASE, current);
      this.setRef(AFTER, current);
    });
  }

  reject(file) {
    this.rejectFiles([file]);
  }

  rejectFiles(files) {
    this.lock(() => this.recorded(files, 'whole file', () => files.forEach((f) => this.restore(f))));
  }

  journal() {
    try { return JSON.parse(fs.readFileSync(path.join(this.dir, 'rejects.json'), 'utf8')); } catch {
      return { stack: [], restored: [] };
    }
  }

  saveJournal(journal) {
    const file = this.tmp('rejects');
    fs.writeFileSync(file, JSON.stringify(journal));
    fs.renameSync(file, path.join(this.dir, 'rejects.json'));
  }

  // Run a reject, remembering what was there so it can be undone.
  recorded(files, what, fn) {
    const before = this.snapshot();
    try {
      fn();
    } finally {
      const after = this.snapshot();
      const changed = files
        .map((f) => ({ path: f, before: this.entry(before, f), after: this.entry(after, f) }))
        .filter((f) => JSON.stringify(f.before) !== JSON.stringify(f.after));
      if (changed.length) {
        const journal = this.journal();
        const id = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
        this.setRef(`refs/review/undo/${id}`, before); // keeps the old contents from being pruned
        journal.stack.push({ id, time: Date.now(), what, files: changed, told: false });
        while (journal.stack.length > 20) this.dropRef(journal.stack.shift().id);
        this.saveJournal(journal);
      }
    }
  }

  dropRef(id) { this.git(['update-ref', '-d', `refs/review/undo/${id}`]); }

  lastReject() {
    const last = this.journal().stack.pop();
    return last ? { what: last.what, files: last.files.map((f) => f.path) } : null;
  }

  // Puts back the most recently rejected content. Without `force`, nothing is
  // written if one of those files has been edited since the reject.
  undoReject(force = false) {
    return this.lock(() => {
      const journal = this.journal();
      const last = journal.stack.pop();
      if (!last) return null;
      const current = this.snapshot();
      const conflicts = last.files
        .filter((f) => JSON.stringify(this.entry(current, f.path)) !== JSON.stringify(f.after))
        .map((f) => f.path);
      if (conflicts.length && !force) return { conflicts };
      for (const f of last.files) this.write(f.path, f.before);
      // Keep restored changes pending, so the next prompt does not accept them as your own edits.
      const after = this.ref(AFTER);
      if (after) this.setRef(AFTER, this.withEntries(after, last.files.map((f) => [f.path, f.before])));
      if (last.told) journal.restored.push(...last.files.map((f) => f.path));
      this.saveJournal(journal);
      this.dropRef(last.id);
      return { files: last.files.map((f) => f.path) };
    });
  }

  takeNotice() {
    const journal = this.journal();
    const fresh = journal.stack.filter((r) => !r.told && Date.now() - r.time < 24 * 60 * 60 * 1000);
    if (!fresh.length && !journal.restored.length) return '';
    const rejected = fresh.flatMap((r) => r.files.map((f) => `- ${JSON.stringify(f.path)} (${r.what}): ${outcome(f)}`));
    const parts = [];
    if (rejected.length) {
      parts.push('The user rejected these changes in the review extension, so they are no longer on disk:', ...new Set(rejected));
    }
    if (journal.restored.length) {
      parts.push('The user undid an earlier reject, so these changes are back:', ...new Set(journal.restored.map((f) => `- ${JSON.stringify(f)}`)));
    }
    parts.push('Read these files again before relying on their contents.');
    journal.stack.forEach((r) => (r.told = true));
    journal.restored = [];
    this.saveJournal(journal);
    return parts.join('\n') + '\n';
  }

  restore(file) {
    this.write(file, this.entry(this.baseline(), file));
  }

  // Make the file on disk match a snapshot entry; no entry means delete it.
  write(file, e) {
    const target = this.safeTarget(file);
    if (e && e.mode === '160000') throw new Error(`${file} is a nested repository; restore it with Git.`);
    if (!e) return fs.rmSync(target, { force: true });
    const data = this.git(['cat-file', 'blob', e.sha]);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (e.mode === '120000') {
      fs.rmSync(target, { force: true });
      return fs.symlinkSync(data.toString(), target);
    }
    if (this.isLink(file)) fs.rmSync(target); // replace the link, not what it points to
    fs.writeFileSync(target, data);
    fs.chmodSync(target, e.mode === '100755' ? 0o755 : 0o644);
  }

  // Changed blocks between baseline and disk. Line numbers are 0-based.
  hunks(file) {
    const before = this.baseContent(file) || Buffer.alloc(0);
    const now = this.read(file);
    if (!now || this.isLink(file) || before.includes(0) || now.includes(0)) return [];
    const a = this.tmp('a');
    const b = this.tmp('b');
    fs.writeFileSync(a, before);
    fs.writeFileSync(b, now);
    try {
      const out = this.git(['diff', '--no-index', '--no-color', '--no-ext-diff', '-U0', a, b], { allow: [0, 1] }).toString('latin1');
      const oldLines = lines(before);
      const newLines = lines(now);
      return [...out.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map((m) => {
        const oldCount = m[2] === undefined ? 1 : Number(m[2]);
        const newCount = m[4] === undefined ? 1 : Number(m[4]);
        const oldStart = oldCount ? Number(m[1]) - 1 : Number(m[1]);
        const newStart = newCount ? Number(m[3]) - 1 : Number(m[3]);
        return {
          oldStart, newStart,
          oldLines: oldLines.slice(oldStart, oldStart + oldCount),
          newLines: newLines.slice(newStart, newStart + newCount),
        };
      });
    } finally {
      fs.rmSync(a, { force: true });
      fs.rmSync(b, { force: true });
    }
  }

  // Re-read the hunks so a button clicked on a stale view cannot edit the wrong lines.
  findHunk(file, hunk) {
    const found = this.hunks(file).find((h) => JSON.stringify(h) === JSON.stringify(hunk));
    if (!found) throw new Error('This block changed since it was shown. Try again.');
    return found;
  }

  acceptHunk(file, hunk) {
    this.lock(() => {
      const h = this.findHunk(file, hunk);
      const base = this.baseline();
      const next = lines(this.baseContent(file) || Buffer.alloc(0));
      next.splice(h.oldStart, h.oldLines.length, ...h.newLines);
      const sha = this.git(['hash-object', '-w', '--stdin', '--no-filters'], { input: join(next) }).toString().trim();
      const old = this.entry(base, file) || this.entry(this.snapshot(), file);
      this.setRef(BASE, this.withEntries(base, [[file, { mode: old.mode, sha }]]));
    });
  }

  rejectHunk(file, hunk) {
    this.lock(() => {
      const h = this.findHunk(file, hunk);
      this.recorded([file], `block at line ${h.newStart + 1}`, () => {
        const next = lines(this.read(file));
        next.splice(h.newStart, h.newLines.length, ...h.oldLines);
        if (!next.length && !this.entry(this.baseline(), file)) fs.rmSync(this.abs(file));
        else fs.writeFileSync(this.safeTarget(file), join(next));
      });
    });
  }
}

// What a reject did to one file, from its state before and after.
function outcome({ before, after }) {
  if (!after) return 'it was a new file and has been removed';
  if (!before) return 'its deletion was rejected, so the file is back';
  return 'the file still exists';
}

// latin1 maps every byte to one character, so any encoding survives a round trip.
const lines = (buf) => buf.toString('latin1').split(/(?<=\n)/).filter((l) => l !== '');
const join = (list) => Buffer.from(list.join(''), 'latin1');

module.exports = { Store, HOME_DIR };
