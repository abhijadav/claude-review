#!/usr/bin/env node
// Claude Code hook. Only reports rejected changes, and never blocks Claude.
const fs = require('fs');
const path = require('path');
const { Store, HOME_DIR } = require('./core');

try {
  const event = JSON.parse(fs.readFileSync(0, 'utf8'));
  const store = new Store(process.env.CLAUDE_PROJECT_DIR || event.cwd);
  const { hook_event_name: name, session_id: session = '', tool_use_id: id = '' } = event;
  // On a new prompt, stdout is added to Claude's context.
  if (name === 'UserPromptSubmit') fs.writeSync(1, store.onPrompt(session, event.prompt));
  else if (name === 'PreToolUse') store.onPreTool(session, id);
  else if (name === 'Stop') store.onStop(session);
  else store.onTool(session, id);
} catch (e) {
  try { fs.appendFileSync(path.join(HOME_DIR, 'hook-errors.log'), `${new Date().toISOString()} ${e.message}\n`); } catch {}
}
process.exit(0);
