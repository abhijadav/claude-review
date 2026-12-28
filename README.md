# Claude Review

> Unofficial extension. Not affiliated with, or endorsed by, Anthropic. "Claude" is a trademark of Anthropic.

**Preview, tested on Linux only.** It restores and deletes files when you reject changes, so keep your work in version control.

Review changes made by Claude Code (or any agent) and accept or reject them.

## Screenshots

Old lines in red, new lines in green, with **Accept** and **Reject** above each block:

![Reviewing a change block by block](media/screenshots/review.png)

**History by prompt:** see what each request changed, and undo it:

![History by prompt panel](media/screenshots/history.png)

The bottom bar:

![Accept all, Reject all and navigation buttons](media/screenshots/toolbar.png)

## Requirements
- Git, for snapshots. The extension shows a message if it is missing.
- Node.js, for the Claude Code hooks.
- Claude Code, to refresh the baseline before each prompt.

## Set up
1. Install the extension and open a project folder.
2. Click **Set up** in the popup to add the Claude Code hooks.
3. Start a new Claude Code session.

## Privacy
The extension sends nothing over the network. Snapshots stay in `~/.claude-review` on your computer.

## Use
- The sidebar lists changed files. Click one to see old lines in red and new lines in green, with Accept / Reject above each block.
- The first time you open a change, the extension sets `diffEditor.codeLens: true` and `diffEditor.renderSideBySide: false` in your user settings (unless already set). This also affects Git diffs. To go back, set `diffEditor.renderSideBySide` to `true`.
- The icons on a row show the diff, accept the file or reject the file.
- "Accept all" and "Reject all" are in the bottom bar and the sidebar title.

After you accept or reject a block, the view scrolls to the next one. When a file is finished, the next changed file opens. The arrows in the bottom bar move between changes and files.

## Keyboard shortcuts
These work while a review tab is open.

| Keys | Action |
|---|---|
| Shift+Alt+J / K | Next / previous change |
| Shift+Alt+L / H | Next / previous file |
| Shift+Alt+Y / N | Accept / reject the block at the cursor |
| Shift+Alt+Enter / Backspace | Accept / reject the file |
| Shift+Alt+U | Undo the last reject (works anywhere) |

## Secret files
`.env`, key and certificate files, and common credential files are never copied into the snapshot store,
so changes to them are not shown for review.

## History by prompt
The sidebar lists what Claude changed for each of your last 50 prompts. Undo a whole prompt or one file of it.
Later edits are kept; a file where they overlap the undo is left unchanged. It needs the hooks, and records
only changes made while Claude is running a tool. The first line of each prompt is saved in `~/.claude-review`.

## Your own edits
With the hooks set up, only what changes while Claude is running a tool is listed for review.
If you and Claude edit the same lines, the file is marked "has your edits" and you are warned before rejecting.

- Edits you make while a tool is running are counted as Claude's.
- Files written by a background command after it returns are counted as yours, so they are not listed.
- Changes by other agents in the same project are counted as yours once Claude Code has run there.

## Disk space
Once a day, file versions that review, undo and history no longer need are removed. Data for a project
folder that no longer exists is removed after 90 days unused. **Claude Review: Clean Up Snapshots** runs it now.

## Undo a reject
Use "Undo reject" in the bottom bar. The last 20 rejects are kept.

## What Claude is told
With the hooks set up, your next prompt tells Claude which files you rejected (paths only).

## How it works
Snapshots are kept in a private Git store under `~/.claude-review`; your repository is not touched.
The hooks refresh the baseline before each prompt. Without hooks, changes accumulate until accepted.

## Limits
- Your own edits made while the agent is working are listed with its changes.
- Files ignored by Git and `node_modules` are not tracked.
- Only the first workspace folder is tracked.

## Uninstall
Run **Claude Review: Remove Claude Code Hooks** in each project, uninstall the extension, then delete `~/.claude-review`.
