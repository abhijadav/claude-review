const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { createClient } = require('./client');
const { installHooks, removeHooks, copyRuntime, hasHooks, hooksOutdated } = require('./hooks-config');
const { available, DOWNLOAD } = require('./requirements');

const SCHEME = 'claude-review';
const PAST = 'claude-history'; // separate, so history tabs are not treated as review tabs

async function showMissing(program, message) {
  const choice = await vscode.window.showErrorMessage(`Claude Review: ${message}`, 'Download', 'Reload Window');
  if (choice === 'Download') vscode.env.openExternal(vscode.Uri.parse(DOWNLOAD[program]));
  if (choice === 'Reload Window') vscode.commands.executeCommand('workbench.action.reloadWindow');
}

const NEEDS_NODE = 'Node.js was not found. The Claude Code hooks need it. Install Node.js, then restart the editor.';

function activate(context) {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) return;
  if (!available('git')) {
    const message = 'Git was not found. Install Git, then restart the editor.';
    context.subscriptions.push(vscode.window.createTreeView('claudeReview.files', {
      treeDataProvider: { getChildren: () => [], getTreeItem: (item) => item },
    }));
    context.subscriptions[context.subscriptions.length - 1].message = message;
    showMissing('git', message);
    return;
  }
  let root;
  try {
    root = fs.realpathSync(folder.uri.fsPath);
    copyRuntime();
  } catch (e) {
    vscode.window.showErrorMessage(`Claude Review: ${e.message}`);
    return;
  }
  const api = createClient(root);
  const abs = (file) => path.join(root, file);
  const readText = (file) => {
    try { return fs.readFileSync(abs(file), 'utf8'); } catch { return ''; }
  };

  let changes = [];
  let generation = 0;
  let timer;
  const hunkCache = new Map();
  const treeChanged = new vscode.EventEmitter();
  const lensChanged = new vscode.EventEmitter();
  const contentChanged = new vscode.EventEmitter();

  const rel = (uri) => path.relative(root, uri.fsPath).split(path.sep).join('/');
  const fileUri = (file) => vscode.Uri.file(abs(file));
  const baseUri = (file) => vscode.Uri.from({ scheme: SCHEME, path: '/' + file });
  const emptyUri = (file) => vscode.Uri.from({ scheme: SCHEME, path: '/' + file, query: 'empty' });
  const find = (file) => changes.find((c) => c.path === file);

  const hunksFor = (file) => {
    if (!find(file)) return Promise.resolve([]);
    if (!hunkCache.has(file)) hunkCache.set(file, api.call('hunks', file).catch(() => []));
    return hunkCache.get(file);
  };

  const tree = vscode.window.createTreeView('claudeReview.files', {
    treeDataProvider: {
      onDidChangeTreeData: treeChanged.event,
      getChildren: (item) => (item ? [] : changes),
      getTreeItem: (c) => {
        const item = new vscode.TreeItem(fileUri(c.path));
        const folderName = path.posix.dirname(c.path);
        const counts = c.binary ? 'binary' : `+${c.added} -${c.removed}`;
        item.description = `${c.mixed ? '⚠ has your edits  ' : ''}${counts}  ${folderName === '.' ? '' : folderName}`;
        item.tooltip = `${c.path} (${{ A: 'new', D: 'deleted' }[c.status] || 'modified'})`;
        item.contextValue = 'change';
        item.command = { command: 'claudeReview.open', title: 'Open', arguments: [c] };
        return item;
      },
    },
  });

  let prompts = [];
  const historyChanged = new vscode.EventEmitter();
  const historyTree = vscode.window.createTreeView('claudeReview.history', {
    treeDataProvider: {
      onDidChangeTreeData: historyChanged.event,
      getChildren: (item) => (item ? (item.files || []).map((f) => ({ ...f, prompt: item.id })) : prompts),
      getTreeItem: (node) => {
        if (node.files) {
          const item = new vscode.TreeItem(node.title, vscode.TreeItemCollapsibleState.Collapsed);
          const undone = node.files.every((f) => f.undone);
          const time = new Date(node.time).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
          item.id = node.id;
          item.description = `${undone ? 'undone · ' : ''}${node.files.length} file(s) · ${time}`;
          item.tooltip = node.title;
          item.contextValue = undone ? 'undonePrompt' : 'prompt';
          return item;
        }
        const item = new vscode.TreeItem(fileUri(node.path));
        const what = !node.before ? 'new' : !node.after ? 'deleted' : 'edited';
        item.description = `${node.undone ? 'undone · ' : ''}${what}`;
        item.contextValue = node.undone ? 'undoneFile' : 'promptFile';
        item.command = { command: 'claudeReview.openHistory', title: 'Open', arguments: [node] };
        return item;
      },
    },
  });

  const bar = (priority, command, color) => {
    const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, priority);
    item.command = command;
    if (color) item.color = new vscode.ThemeColor(color);
    context.subscriptions.push(item);
    return item;
  };
  const summary = bar(103, 'claudeReview.files.focus');
  const nav = [
    ['$(chevron-left)', 'previousFile', 'Previous file'],
    ['$(arrow-up)', 'previousChange', 'Previous change'],
    ['$(arrow-down)', 'nextChange', 'Next change'],
    ['$(chevron-right)', 'nextFile', 'Next file'],
  ].map(([text, command, tooltip], i) => {
    const item = bar(100 - i, `claudeReview.${command}`);
    item.text = text;
    item.tooltip = tooltip;
    return item;
  });
  const acceptBar = bar(102, 'claudeReview.acceptAll', 'testing.iconPassed');
  const rejectBar = bar(101, 'claudeReview.rejectAll', 'testing.iconFailed');
  const undoBar = bar(96, 'claudeReview.undoReject');
  undoBar.text = '$(redo) Undo reject';
  acceptBar.text = '$(check-all) Accept all';
  rejectBar.text = '$(discard) Reject all';

  const added = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor('diffEditor.insertedLineBackground'),
    overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.addedForeground'),
  });
  const removed = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor('diffEditor.removedLineBackground'),
  });

  const note = vscode.window.createTextEditorDecorationType({
    after: { color: new vscode.ThemeColor('editorCodeLens.foreground') },
  });

  const decorate = async (editor) => {
    if (editor.document.uri.scheme !== 'file') return;
    const input = vscode.window.tabGroups.all.find((g) => g.viewColumn === editor.viewColumn)?.activeTab?.input;
    const inDiff = !editor.viewColumn || (input instanceof vscode.TabInputTextDiff && input.original.scheme === SCHEME);
    const green = [];
    const red = [];
    const notes = [];
    const seen = generation;
    const list = inDiff || editor.document.isDirty ? [] : await hunksFor(rel(editor.document.uri));
    if (seen !== generation) return; // a newer scan will draw this
    const last = editor.document.lineCount - 1;
    for (const h of list) {
      const start = Math.min(h.newStart, last);
      if (h.newLines.length) green.push({ range: new vscode.Range(start, 0, Math.min(start + h.newLines.length - 1, last), 0) });
      if (h.oldLines.length) {
        const old = Buffer.from(h.oldLines.join(''), 'latin1').toString('utf8');
        const hoverMessage = new vscode.MarkdownString('**Before:**').appendCodeblock(old, editor.document.languageId);
        const end = editor.document.lineAt(start).range.end;
        notes.push({
          range: new vscode.Range(end, end),
          hoverMessage,
          renderOptions: { after: { contentText: `   − ${h.oldLines.length} line(s) removed, hover to see` } },
        });
        if (!h.newLines.length) red.push({ range: new vscode.Range(end, end), hoverMessage });
      }
    }
    editor.setDecorations(added, green);
    editor.setDecorations(removed, red);
    editor.setDecorations(note, notes);
  };

  let scanning;
  let again = false;
  let failed = false;
  // Resolves once a scan that started after this call has been shown.
  const refresh = () => {
    clearTimeout(timer);
    again = true;
    scanning = scanning || (async () => {
      while (again) {
        again = false;
        await scan();
      }
      scanning = undefined;
    })();
    return scanning;
  };
  const scan = async () => {
    let last;
    try {
      [changes, last, prompts] = await Promise.all([api.call('changes'), api.call('lastReject'), api.call('prompts')]);
      failed = false;
    } catch (e) {
      if (!failed) vscode.window.showErrorMessage(`Claude Review: ${e.message}`);
      failed = true;
      return;
    }
    vscode.commands.executeCommand('setContext', 'claudeReview.canUndo', !!last);
    last ? undoBar.show() : undoBar.hide();
    generation++;
    hunkCache.clear();
    const plus = changes.reduce((n, c) => n + c.added, 0);
    const minus = changes.reduce((n, c) => n + c.removed, 0);
    summary.text = `$(diff) ${changes.length} file(s) changed  +${plus} -${minus}`;
    for (const item of [summary, acceptBar, rejectBar, ...nav]) changes.length ? item.show() : item.hide();
    tree.badge = { value: changes.length, tooltip: `${changes.length} file(s) to review` };
    tree.message = changes.length ? undefined : 'No changes to review.';
    treeChanged.fire();
    historyTree.message = prompts.length ? undefined : 'Changes made from your next prompts appear here.';
    historyChanged.fire();
    lensChanged.fire();
    for (const doc of vscode.workspace.textDocuments) {
      if (doc.uri.scheme === SCHEME) contentChanged.fire(doc.uri);
    }
    vscode.window.visibleTextEditors.forEach(decorate);
  };
  const soon = () => {
    clearTimeout(timer);
    timer = setTimeout(refresh, 700);
  };

  const run = (fn) => async (...args) => {
    try {
      await fn(...args);
    } catch (e) {
      vscode.window.showErrorMessage(`Claude Review: ${e.message}`);
    }
    await refresh();
  };

  // Not awaited: the popup stays open while you carry on reviewing.
  const offerUndo = (message) =>
    vscode.window.showInformationMessage(message, 'Undo').then((choice) => choice && commands.undoReject());

  // A command can come from the tree (a change) or an editor title (a uri).
  const fileOf = (arg) => {
    if (arg?.path && arg.status) return arg.path;
    if (!arg && activeFile()) return activeFile();
    const uri = arg instanceof vscode.Uri ? arg : vscode.window.activeTextEditor?.document.uri;
    if (!uri) throw new Error('No file selected.');
    return uri.scheme === SCHEME ? uri.path.slice(1) : rel(uri);
  };

  const ensureSaved = (files) => {
    const dirty = vscode.workspace.textDocuments.find((d) => d.isDirty && d.uri.scheme === 'file' && files.includes(rel(d.uri)));
    if (dirty) throw new Error(`Save or revert ${rel(dirty.uri)} first.`);
  };

  const confirm = async (message, action) =>
    (await vscode.window.showWarningMessage(message, { modal: true }, action)) === action;

  // Inline red/green diff with block buttons. Written to user settings because
  // Antigravity hides the buttons when these are only extension defaults.
  const useInlineDiff = async () => {
    const config = vscode.workspace.getConfiguration('diffEditor');
    for (const [key, value] of [['codeLens', true], ['renderSideBySide', false]]) {
      if (config.inspect(key).globalValue === undefined) await config.update(key, value, vscode.ConfigurationTarget.Global);
    }
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // The file shown in the active tab, whether it is a review diff or a normal editor.
  const activeFile = () => {
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    if (input instanceof vscode.TabInputTextDiff && input.original.scheme === SCHEME) return input.original.path.slice(1);
    const uri = vscode.window.activeTextEditor?.document.uri;
    return uri?.scheme === 'file' ? rel(uri) : undefined;
  };

  const editorFor = (file) =>
    vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === fileUri(file).toString());

  const reveal = async (file, hunk) => {
    let editor = editorFor(file);
    // Wait for the editor to open, or to reload the file after a reject.
    for (let i = 0; i < 20 && (!editor || editor.document.getText().replace(/^\uFEFF/, '') !== readText(file).replace(/^\uFEFF/, '')); i++) {
      await sleep(100);
      editor = editorFor(file);
    }
    if (!editor || !hunk) return;
    const line = Math.min(hunk.newStart, editor.document.lineCount - 1);
    const range = new vscode.Range(line, 0, line, 0);
    editor.selection = new vscode.Selection(range.start, range.start);
    editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
  };

  const openFile = async (file, last = false) => {
    const change = find(file);
    if (!change) return;
    await commands.open(change);
    if (change.status === 'D' || change.binary) return;
    const list = await hunksFor(file);
    await reveal(file, list[last ? list.length - 1 : 0]);
  };

  const closeDiff = async (file) => {
    const tabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) =>
      t.input instanceof vscode.TabInputTextDiff && t.input.original.scheme === SCHEME && t.input.original.path === '/' + file);
    if (tabs.length) await vscode.window.tabGroups.close(tabs);
  };

  // Run an accept or reject, then move to whatever is left to review.
  const review = async (file, action, from = 0) => {
    const order = changes.map((c) => c.path);
    const wasOpen = activeFile() === file;
    await run(action)();
    if (find(file)) {
      // Next block in this file, wrapping to the first one.
      const list = await hunksFor(file);
      if (wasOpen) await reveal(file, list.find((h) => h.newStart >= from) || list[0]);
      return;
    }
    await closeDiff(file);
    if (!wasOpen) return;
    const at = order.indexOf(file);
    const next = [...order.slice(at + 1), ...order.slice(0, at)].find(find);
    if (next) await openFile(next);
  };

  const stepFile = async (step) => {
    if (!changes.length) return;
    const at = changes.findIndex((c) => c.path === activeFile());
    const next = at < 0 ? (step > 0 ? 0 : changes.length - 1) : (at + step + changes.length) % changes.length;
    await openFile(changes[next].path, false);
  };

  // Previous or next block, carrying on into the neighbouring file.
  const stepChange = async (step) => {
    const file = activeFile();
    if (!file || !find(file)) return stepFile(step);
    const list = await hunksFor(file);
    const editor = editorFor(file);
    if (editor && list.length) {
      const last = editor.document.lineCount - 1;
      const line = editor.selection.active.line;
      const at = (h) => Math.min(h.newStart, last);
      const hunk = step > 0 ? list.find((h) => at(h) > line) : [...list].reverse().find((h) => at(h) < line);
      if (hunk) return reveal(file, hunk);
    }
    const index = changes.findIndex((c) => c.path === file);
    await openFile(changes[(index + step + changes.length) % changes.length].path, step < 0);
  };

  const setUpHooks = async () => {
    if (!available('node')) return void showMissing('node', NEEDS_NODE);
    const file = installHooks(root);
    if (!changes.length) await api.call('acceptAll');
    vscode.window.showInformationMessage(`Hooks added to ${file}. Start a new Claude Code session to use them.`);
  };

  // Ask once per project, so setup does not depend on finding a menu item.
  const offerSetup = async () => {
    if (hooksOutdated(root)) {
      const update = await vscode.window.showInformationMessage(
        'Claude Review: update the Claude Code hooks, so your own edits are kept out of the review?', 'Update');
      if (update) await run(setUpHooks)();
      return;
    }
    if (hasHooks(root) || context.workspaceState.get('noSetupPrompt')) return;
    const choice = await vscode.window.showInformationMessage(
      'Claude Review: set up Claude Code for this project? This adds hooks to .claude/settings.local.json.',
      'Set up', "Don't ask again");
    if (choice === "Don't ask again") await context.workspaceState.update('noSetupPrompt', true);
    if (choice === 'Set up') await run(setUpHooks)();
  };

  // Keyboard accept/reject works on the block nearest the cursor.
  const currentBlock = async (command) => {
    const file = activeFile();
    if (!file) return;
    const list = await hunksFor(file);
    const editor = editorFor(file);
    if (!list.length || !editor) return commands[command === 'acceptHunk' ? 'accept' : 'reject']();
    const line = editor.selection.active.line;
    const distance = (h) => Math.max(h.newStart - line, line - (h.newStart + Math.max(h.newLines.length, 1) - 1), 0);
    const nearest = list.reduce((a, b) => (distance(b) < distance(a) ? b : a));
    await commands[command](file, nearest);
  };

  const setReviewing = () => {
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    const reviewing = input instanceof vscode.TabInputTextDiff && input.original.scheme === SCHEME;
    vscode.commands.executeCommand('setContext', 'claudeReview.reviewing', reviewing);
  };

  const undoHistory = async (id, file, title) => {
    const what = file ? `the changes to ${file} from` : 'everything changed by';
    if (!(await confirm(`Undo ${what} the prompt "${title}"? Later edits are kept.`, 'Undo'))) return;
    ensureSaved(file ? [file] : prompts.find((p) => p.id === id).files.map((f) => f.path));
    const { files, skipped } = await api.call('undoPrompt', id, file);
    if (skipped.length) {
      vscode.window.showWarningMessage(`Left unchanged, because later edits overlap: ${skipped.join(', ')}`);
    }
    if (files.length) offerUndo(`Undid the changes in ${files.length} file(s).`);
  };

  // In a worker of its own, so review actions do not wait for it.
  const cleanUp = async (force) => {
    const cleaner = createClient(root);
    try {
      return await cleaner.call('cleanup', { force });
    } finally {
      cleaner.dispose();
    }
  };
  const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

  const commands = {
    cleanUp: run(async () => {
      const result = await cleanUp(true);
      vscode.window.showInformationMessage(`Claude Review: snapshots for this project went from ${mb(result.before)} to ${mb(result.after)}.`);
    }),
    openHistory: async (node) => {
      await useInlineDiff();
      const uri = (entry) => vscode.Uri.from({ scheme: PAST, path: '/' + node.path, query: entry?.sha || '' });
      return vscode.commands.executeCommand('vscode.diff', uri(node.before), uri(node.after), `${path.posix.basename(node.path)} (that prompt)`);
    },
    undoPrompt: run((node) => undoHistory(node.id, undefined, node.title)),
    undoPromptFile: run((node) => undoHistory(node.prompt, node.path, prompts.find((p) => p.id === node.prompt).title)),
    acceptCurrentBlock: () => currentBlock('acceptHunk'),
    rejectCurrentBlock: () => currentBlock('rejectHunk'),
    removeHooks: run(async () => {
      if (!(await confirm('Remove the Claude Review hooks from this project?', 'Remove hooks'))) return;
      removeHooks(root);
    }),
    open: (c) => (c.binary ? vscode.window.showTextDocument(fileUri(c.path)) : commands.diff(c)),
    diff: async (arg) => {
      await useInlineDiff();
      const file = fileOf(arg);
      const right = find(file)?.status === 'D' ? emptyUri(file) : fileUri(file);
      return vscode.commands.executeCommand('vscode.diff', baseUri(file), right, `${path.posix.basename(file)} (before ↔ now)`);
    },
    accept: async (arg) => {
      const file = fileOf(arg);
      await review(file, () => api.call('accept', file));
    },
    reject: async (arg) => {
      const file = fileOf(arg);
      if (!find(file)) return;
      await review(file, async () => {
        ensureSaved([file]);
        const warning = find(file)?.mixed ? ' You edited the same lines, so your edits there will be undone too.' : '';
        if (!(await confirm(`Undo all changes in ${file}?${warning}`, 'Reject'))) return;
        await api.call('reject', file);
        offerUndo(`Rejected changes in ${file}.`);
      });
    },
    nextChange: () => stepChange(1),
    previousChange: () => stepChange(-1),
    nextFile: () => stepFile(1),
    previousFile: () => stepFile(-1),
    acceptAll: run(() => api.call('acceptAll')),
    rejectAll: run(async () => {
      const files = changes.map((c) => c.path);
      if (!files.length) return;
      ensureSaved(files);
      const mixed = changes.filter((c) => c.mixed).length;
      const warning = mixed ? ` ${mixed} of them include your own edits to the same lines, which will be undone too.` : '';
      if (await confirm(`Undo all changes in ${files.length} file(s)? New files will be deleted.${warning}`, 'Reject all')) {
        await api.call('rejectFiles', files);
        offerUndo(`Rejected changes in ${files.length} file(s).`);
      }
    }),
    undoReject: run(async () => {
      const last = await api.call('lastReject');
      if (!last) return void vscode.window.showInformationMessage('There is no reject to undo.');
      ensureSaved(last.files);
      const result = await api.call('undoReject');
      if (result?.conflicts && (await confirm(`${result.conflicts.join(', ')} changed after the reject. Overwrite with the rejected version?`, 'Overwrite'))) {
        await api.call('undoReject', true);
      }
    }),
    acceptHunk: (file, hunk) => review(file, () => api.call('acceptHunk', file, hunk), hunk.newStart),
    rejectHunk: (file, hunk) => review(file, async () => {
      ensureSaved([file]);
      await api.call('rejectHunk', file, hunk);
    }, hunk.newStart),
    refresh,
    installHooks: run(async () => {
      if (await confirm('Add Claude Code hooks to .claude/settings.local.json in this project?', 'Add hooks')) await setUpHooks();
    }),
  };

  const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, '**/*'));
  const ignore = /(^|\/)(node_modules|\.git)(\/|$)/;
  const onFile = (uri) => ignore.test(rel(uri)) || soon();

  context.subscriptions.push(
    api, historyTree, tree, added, removed, note, watcher,
    watcher.onDidChange(onFile),
    watcher.onDidCreate(onFile),
    watcher.onDidDelete(onFile),
    vscode.workspace.onDidSaveTextDocument(soon),
    vscode.window.tabGroups.onDidChangeTabs(setReviewing),
    vscode.window.tabGroups.onDidChangeTabGroups(setReviewing),
    vscode.window.onDidChangeVisibleTextEditors((editors) => editors.forEach(decorate)),
    vscode.window.onDidChangeWindowState((s) => s.focused && soon()),
    vscode.workspace.registerTextDocumentContentProvider(SCHEME, {
      onDidChange: contentChanged.event,
      provideTextDocumentContent: async (uri) => {
        if (uri.query === 'empty') return '';
        const content = await api.call('baseContent', uri.path.slice(1));
        return content ? Buffer.from(content).toString() : '';
      },
    }),
    vscode.workspace.registerTextDocumentContentProvider(PAST, {
      provideTextDocumentContent: async (uri) =>
        uri.query ? Buffer.from(await api.call('blob', uri.query)).toString() : '',
    }),
    vscode.languages.registerCodeLensProvider({ scheme: 'file' }, {
      onDidChangeCodeLenses: lensChanged.event,
      provideCodeLenses: async (doc) => {
        if (doc.isDirty) return [];
        const file = rel(doc.uri);
        const list = await hunksFor(file);
        return list.flatMap((h, i) => {
          const line = Math.min(h.newStart, doc.lineCount - 1);
          const range = new vscode.Range(line, 0, line, 0);
          const lens = (title, command) => new vscode.CodeLens(range, { title, command: `claudeReview.${command}`, arguments: [file, h] });
          const reject = find(file)?.mixed ? '$(warning) Reject (file has your edits)' : '$(discard) Reject';
          return [lens(`$(check) Accept (${i + 1}/${list.length})`, 'acceptHunk'), lens(reject, 'rejectHunk')];
        });
      },
    }),
    ...Object.entries(commands).map(([name, fn]) => vscode.commands.registerCommand(`claudeReview.${name}`, fn)),
    { dispose: () => clearTimeout(timer) },
  );
  setReviewing();
  refresh().then(offerSetup);
  const cleanLater = setTimeout(() => cleanUp(false).catch(() => {}), 30000);
  context.subscriptions.push({ dispose: () => clearTimeout(cleanLater) });
  if (hasHooks(root) && !available('node')) showMissing('node', NEEDS_NODE);
}

module.exports = { activate, deactivate: () => {} };
