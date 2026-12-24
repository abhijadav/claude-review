#!/usr/bin/env node
// Claude Code hook. Only reports rejected changes, and never blocks Claude.
const fs = require('fs');
const path = require('path');
const { Store, HOME_DIR } = require('./core');

try {
  const event = JSON.parse(fs.readFileSync(0, 'utf8'));
  const store = new Store(process.env.CLAUDE_PROJECT_DIR || event.cwd);
  // On a new prompt, stdout is added to Claude's context.
  if (event.hook_event_name === 'UserPromptSubmit') fs.writeSync(1, store.onPrompt());
  else store.onTool();
} catch (e) {
  try { fs.appendFileSync(path.join(HOME_DIR, 'hook-errors.log'), `${new Date().toISOString()} ${e.message}\n`); } catch {}
}
process.exit(0);
