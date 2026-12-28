const fs = require('fs');
const path = require('path');
const { HOME_DIR } = require('./core');

// Adds our hooks to <project>/.claude/settings.local.json, keeping what is there.
function installHooks(root) {
  const bin = path.join(HOME_DIR, 'bin');
  copyRuntime(bin);
  const file = path.join(root, '.claude', 'settings.local.json');
  const settings = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const command = `node "${path.join(bin, 'hook.js')}"`;
  removeHooks(root); // so an older set is replaced, not added to
  if (fs.existsSync(file)) Object.assign(settings, { hooks: JSON.parse(fs.readFileSync(file, 'utf8')).hooks });
  settings.hooks = settings.hooks || {};
  const tools = 'Edit|Write|NotebookEdit|Bash|mcp__.*';
  const events = [['UserPromptSubmit'], ['PreToolUse', tools], ['PostToolUse', tools], ['PostToolUseFailure', tools], ['Stop']];
  for (const [event, matcher] of events) {
    const groups = (settings.hooks[event] = settings.hooks[event] || []);
    if (groups.some((g) => (g.hooks || []).some((h) => h.command === command))) continue;
    groups.push({ ...(matcher && { matcher }), hooks: [{ type: 'command', command }] });
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
  return file;
}

// Takes out only our hooks, leaving everything else as it was.
function removeHooks(root) {
  const file = path.join(root, '.claude', 'settings.local.json');
  if (!fs.existsSync(file)) return;
  const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
  const command = `node "${path.join(HOME_DIR, 'bin', 'hook.js')}"`;
  for (const [event, groups] of Object.entries(settings.hooks || {})) {
    const kept = groups
      .map((g) => ({ ...g, hooks: (g.hooks || []).filter((h) => h.command !== command) }))
      .filter((g) => g.hooks.length);
    if (kept.length) settings.hooks[event] = kept;
    else delete settings.hooks[event];
  }
  if (settings.hooks && !Object.keys(settings.hooks).length) delete settings.hooks;
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
}

function hasHooks(root) {
  try {
    const text = fs.readFileSync(path.join(root, '.claude', 'settings.local.json'), 'utf8');
    return text.includes(JSON.stringify(path.join(HOME_DIR, 'bin', 'hook.js')).slice(1, -1));
  } catch {
    return false;
  }
}

// True when this project has our hooks from an older version.
function hooksOutdated(root) {
  if (!hasHooks(root)) return false;
  const settings = JSON.parse(fs.readFileSync(path.join(root, '.claude', 'settings.local.json'), 'utf8'));
  return !JSON.stringify(settings.hooks?.PreToolUse || []).includes('hook.js');
}

function copyRuntime(bin = path.join(HOME_DIR, 'bin')) {
  fs.mkdirSync(bin, { recursive: true });
  for (const name of ['core.js', 'hook.js']) fs.copyFileSync(path.join(__dirname, name), path.join(bin, name));
}

module.exports = { installHooks, removeHooks, copyRuntime, hasHooks, hooksOutdated };
