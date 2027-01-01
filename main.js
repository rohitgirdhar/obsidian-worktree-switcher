'use strict';

/*
 * Worktree Switcher
 * Derived from Worktree Viewer by Sebastian Winkler, MIT licensed.
 * Same-window switching and deletion recovery by Rohit Girdhar.
 * See LICENSE and NOTICE for attribution.
 */

/*
MIT License

Copyright (c) 2026 Sebastian Winkler
Copyright (c) 2026 Rohit Girdhar

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
let obsidian = null;
try { obsidian = require('obsidian'); } catch (_) { /* running under node, not Obsidian */ }

const { execFile } = require('child_process');
const { promisify } = require('util');
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const execFileP = promisify(execFile);

// ---------------- pure core (tested via `node --test`) ----------------

// `offline` stops partial clones from downloading missing objects: Git 2.45
// and later honor GIT_NO_LAZY_FETCH, and an empty protocol list blocks the
// transport on older versions. The lookup then fails instead. Paths in
// offline lookups are literal, so note names with wildcards match themselves.
async function git(cwd, args, { offline = false } = {}) {
  const readOnly = new Set(['status', 'diff', 'log', 'rev-parse', 'merge-base', 'ls-tree', 'cat-file']);
  invariant(Array.isArray(args) && args.length > 0 &&
    (readOnly.has(args[0]) || (args[0] === 'worktree' && args[1] === 'list')),
    'Worktree Switcher only runs read-only Git queries.');
  try {
    // Avoid index locks and external diff tools during background queries.
    const safeArgs = args[0] === 'diff' ? ['diff', '--no-ext-diff', '--no-textconv', '--no-color', ...args.slice(1)] : args;
    const env = offline ? { ...require('process').env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_LITERAL_PATHSPECS: '1' } : undefined;
    const { stdout } = await execFileP('git', ['--no-optional-locks', ...safeArgs], { cwd, env, maxBuffer: 10 * 1024 * 1024 });
    return stdout;
  } catch (err) {
    throw new Error((err.stderr || '').trim() || err.message, { cause: err });
  }
}

async function linkedWorktreeCreationTime(worktreePath) {
  // The checkout's Git directory survives a move. Read its pointer directly
  // so sorting the list doesn't start a Git process in every worktree.
  const file = path.join(worktreePath, '.git');
  try {
    const stat = await fs.promises.lstat(file);
    if (!stat.isFile() || stat.size > 16384) return null;
    const pointer = (await fs.promises.readFile(file, 'utf8')).replace(/\r?\n$/, '');
    if (!pointer.startsWith('gitdir: ') || pointer.length === 8) return null;
    const gitDir = path.resolve(worktreePath, pointer.slice(8));
    const { birthtimeMs, ctimeMs } = await fs.promises.stat(gitDir);
    // Some filesystems report zero or ctime in place of a creation timestamp.
    return birthtimeMs > 0 && birthtimeMs !== ctimeMs ? birthtimeMs : null;
  } catch (error) {
    // Missing or unreadable creation metadata must not block switching.
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return null;
    throw error;
  }
}

// Parses `git worktree list --porcelain` output into worktree objects.
function parseWorktrees(output) {
  return output
    .split(/\n\n+/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      const wt = {};
      for (const line of block.split('\n')) {
        const [key, ...rest] = line.split(' ');
        const value = rest.join(' ');
        if (key === 'worktree') wt.path = value;
        else if (key === 'HEAD') wt.head = value;
        else if (key === 'branch') wt.branch = value.replace(/^refs\/heads\//, '');
        else if (key === 'bare') wt.bare = true;
        else if (key === 'locked') wt.locked = true;
        else if (key === 'prunable') wt.prunable = true;
      }
      return wt;
    })
    .filter((wt) => wt.path);
}

// All parsed git output uses -z (NUL-separated): git C-quotes paths with
// spaces/non-ASCII in newline mode, which corrupts every downstream path use.

// Parses `git diff --name-status -z` output; renames report the new path.
function parseNameStatus(output) {
  const tokens = output.split('\0').filter(Boolean);
  const changes = [];
  for (let i = 0; i < tokens.length; i++) {
    const status = tokens[i][0];
    if (status === 'R' || status === 'C') {
      changes.push({ status, path: tokens[i + 2] }); // src, then dst
      i += 2;
    } else {
      changes.push({ status, path: tokens[i + 1] });
      i += 1;
    }
  }
  return changes.filter((c) => c.path);
}

// Parses `git diff --numstat -z` into path -> changed line count (added +
// deleted). Renames report the new path. Binary files count as 0 lines.
function parseNumstat(output) {
  const tokens = output.split('\0');
  const lines = new Map();
  for (let i = 0; i < tokens.length; i++) {
    if (!tokens[i]) continue;
    const match = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(tokens[i]);
    invariant(match, `Unexpected git numstat output: ${tokens[i]}`);
    let file = match[3];
    if (file === '') { file = tokens[i + 2]; i += 2; } // rename: src, then dst
    invariant(file, 'Git numstat output ended inside a rename entry.');
    const count = (n) => (n === '-' ? 0 : parseInt(n, 10));
    lines.set(file, count(match[1]) + count(match[2]));
  }
  return lines;
}

// Picks the change with the most changed lines; ties go to the first path.
function largestChange(changes) {
  let best = null;
  for (const change of changes) {
    invariant(Number.isInteger(change.lines), `Missing line count for ${change.path}.`);
    if (!best || change.lines > best.lines || (change.lines === best.lines && change.path < best.path)) best = change;
  }
  return best;
}

// Parses `git status --porcelain -z` into {xy, path} entries.
function parseStatusZ(statusOut) {
  const tokens = statusOut.split('\0');
  const entries = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t) continue;
    const xy = t.slice(0, 2);
    entries.push({ xy, path: t.slice(3) });
    if (xy[0] === 'R' || xy[0] === 'C') i += 1; // skip the following orig-path token
  }
  return entries;
}

// Untracked entries from `git status --porcelain -z`, rendered as status '?'.
function parseUntracked(statusOut) {
  return parseStatusZ(statusOut)
    .filter((e) => e.xy === '??')
    .map((e) => ({ status: '?', path: e.path }));
}

// Union of diff changes and untracked entries; diff status wins on collision.
function unionChanges(diffChanges, untracked) {
  const seen = new Set(diffChanges.map((c) => c.path));
  return diffChanges.concat(untracked.filter((u) => !seen.has(u.path)));
}

function relativeTime(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
}

function invariant(condition, message) {
  if (!condition) throw new Error(message);
}

function within(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function readWorktreeFile(root, file) {
  invariant(typeof file === 'string' && file.length > 0 && !path.isAbsolute(file),
    'Preview paths must be relative to the selected worktree.');
  const realRoot = fs.realpathSync(root);
  const candidate = path.resolve(realRoot, file);
  invariant(within(realRoot, candidate), 'The preview path escapes its worktree.');
  const realFile = fs.realpathSync(candidate);
  invariant(within(realRoot, realFile), 'The preview symlink escapes its worktree.');
  return fs.readFileSync(realFile, 'utf8');
}

// Worktrees keep their own files. Switching opens the corresponding vault;
// it never checks out a branch or copies note contents between worktrees.
// A cached source path remains usable after external cleanup removes its folder.
// Resolve the surviving ancestor so symlinks cannot bypass containment checks.
function realpathWithMissingTail(value) {
  try { return fs.realpathSync(value); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const parent = path.dirname(value);
    invariant(parent !== value, 'Cannot resolve the source vault path.');
    return path.join(realpathWithMissingTail(parent), path.basename(value));
  }
}

function resolveWorktreeVault(sourceVault, sourceWorktree, targetWorktree, { allowMissingSource = false } = {}) {
  for (const value of [sourceVault, sourceWorktree, targetWorktree]) {
    invariant(typeof value === 'string' && path.isAbsolute(value), 'Vault and worktree paths must be absolute.');
  }
  const source = allowMissingSource ? realpathWithMissingTail(sourceWorktree) : fs.realpathSync(sourceWorktree);
  const vault = allowMissingSource ? realpathWithMissingTail(sourceVault) : fs.realpathSync(sourceVault);
  const target = fs.realpathSync(targetWorktree);
  invariant(within(source, vault), 'The current vault is outside the selected repository.');
  const targetVault = path.join(target, path.relative(source, vault));
  invariant(fs.existsSync(targetVault) && fs.statSync(targetVault).isDirectory(),
    `This worktree does not contain a vault at ${targetVault}.`);
  invariant(within(target, fs.realpathSync(targetVault)), 'The target vault points outside its worktree.');
  return fs.realpathSync(targetVault);
}

// Obsidian's desktop adapter has no public root-switch API. Keep these private
// calls together, validate their shape before touching the current vault, and
// reconcile through its own filesystem events so core views see the same files.
const WORKTREE_ROOT = Symbol.for('worktree-switcher.root-routing');

function assertSwitchableAdapter(adapter, metadataCache) {
  for (const method of ['getBasePath', 'getFullRealPath', 'queue', 'stopWatch',
    'startWatchPath', 'watchHiddenRecursive', 'reconcileFile', 'reconcileDeletion']) {
    invariant(typeof adapter[method] === 'function', `This Obsidian version cannot switch in place: missing adapter.${method}.`);
  }
  invariant(typeof adapter.basePath === 'string' && adapter.basePath === adapter.getBasePath(), 'Unsupported desktop adapter root.');
  invariant(adapter.files && typeof adapter.handler === 'function', 'The vault filesystem is not ready.');
  invariant(metadataCache && typeof metadataCache.workQueue?.queue === 'function' &&
    typeof metadataCache.saveFileCache === 'function', 'This Obsidian version cannot refresh the metadata index in place.');
}

async function scanWorktreeVault(root) {
  root = await fs.promises.realpath(root);
  const entries = new Map();
  async function visit(relative, ancestors) {
    const absolute = path.join(root, relative);
    const real = await fs.promises.realpath(absolute);
    invariant(real === root || real.startsWith(root + path.sep), `A vault symlink escapes its worktree: ${relative}`);
    const stat = await fs.promises.stat(absolute);
    const normalized = relative.replace(/[\u00a0\u202f]/g, ' ').normalize('NFC');
    invariant(!entries.has(normalized), `Two vault paths normalize to the same name: ${relative}`);
    invariant(stat.isFile() || stat.isDirectory(), `Unsupported vault entry: ${relative}`);
    if (relative) entries.set(normalized, { raw: relative, type: stat.isDirectory() ? 'folder' : 'file' });
    if (stat.isDirectory()) {
      invariant(!ancestors.has(real), `A vault symlink forms a loop: ${relative}`);
      const next = new Set([...ancestors, real]);
      for (const name of (await fs.promises.readdir(absolute)).sort()) {
        if (!name.startsWith('.')) await visit(relative ? relative + '/' + name : name, next);
      }
    }
  }
  await visit('', new Set());
  return entries;
}

function pinWorktreeConfig(adapter, configDir) {
  invariant(typeof configDir === 'string' && configDir.startsWith('.') && configDir !== '.' && configDir !== '..' && !configDir.includes('/') && !configDir.includes('\\'), 'Unsupported vault configuration folder.');
  if (adapter[WORKTREE_ROOT]) {
    invariant(adapter[WORKTREE_ROOT].configDir === configDir, 'The vault configuration folder changed. Restart Obsidian before switching.');
    return;
  }
  const original = adapter.getFullRealPath;
  const state = { home: adapter.getBasePath(), configDir };
  adapter.getFullRealPath = function (relative) {
    const clean = relative.replace(/\\/g, '/').replace(/^\/+/, '');
    if (clean === configDir || clean.startsWith(configDir + '/')) {
      const destination = path.resolve(state.home, clean);
      invariant(destination === path.join(state.home, configDir) || destination.startsWith(path.join(state.home, configDir) + path.sep), 'Configuration path escapes its folder.');
      return destination;
    }
    return original.call(this, relative);
  };
  adapter[WORKTREE_ROOT] = state;
}

async function reconcileWorktreeRoot(adapter, vault, metadataCache, root, entries, handler) {
  adapter.stopWatch();
  adapter.basePath = root;
  adapter.handler = handler;
  // Remove absent entries and type changes, children first. These events only
  // update Obsidian's in-memory tree; no file is deleted from either worktree.
  const removed = Object.keys(adapter.files).filter((name) => name !== '/' &&
    !isHiddenPath(name) &&
    (!entries.has(name) || entries.get(name).type !== adapter.files[name].type));
  for (const name of removed.sort((a, b) => b.length - a.length)) {
    await adapter.reconcileDeletion(adapter.files[name]?.realpath || name, name, true);
  }
  // Invalidate metadata even when two branch versions have identical mtimes and
  // sizes. External tools may preserve both while changing the actual contents.
  for (const [name, entry] of entries) {
    if (entry.type === 'file') {
      metadataCache.saveFileCache(name, null);
      if (adapter.files[name]?.type === 'file') adapter.files[name].mtime = -1;
    }
  }
  await adapter.startWatchPath('/');
  for (const [name, entry] of entries) await adapter.reconcileFile(entry.raw, name, true);
  await adapter.watchHiddenRecursive(vault.configDir);
  const actual = new Set(vault.getFiles().map((file) => file.path));
  const expected = [...entries].filter(([, entry]) => entry.type === 'file').map(([name]) => name);
  invariant(actual.size === expected.length && expected.every((name) => actual.has(name)), 'The worktree file tree did not refresh completely.');
}

async function rebaseWorktreeVault(vault, metadataCache, destination) {
  const adapter = vault.adapter;
  assertSwitchableAdapter(adapter, metadataCache);
  const target = await fs.promises.realpath(destination);
  const before = adapter.getBasePath();
  invariant(target !== before, 'This worktree is already open.');
  const nextEntries = await scanWorktreeVault(target);
  let previousEntries;
  try { previousEntries = await scanWorktreeVault(before); } catch (error) {
    if (error.code !== 'ENOENT' || fs.existsSync(before)) throw error;
    previousEntries = null;
  }
  const handler = adapter.handler;
  pinWorktreeConfig(adapter, vault.configDir);
  adapter.stopWatch();
  // Finish source writes and metadata reads before redirecting any paths. Never
  // wait for metadata from inside the filesystem queue: it reads via that queue.
  try {
    await adapter.queue(async () => {});
    await metadataCache.workQueue.queue(async () => {});
    await adapter.queue(() => reconcileWorktreeRoot(adapter, vault, metadataCache, target, nextEntries, handler));
  } catch (error) {
    if (!previousEntries) {
      // Restore the routing identity so another recovery attempt is possible,
      // without recreating a deleted worktree or writing into the destination.
      adapter.stopWatch();
      adapter.basePath = before;
      adapter.handler = handler;
      throw new Error(`Could not open the target vault. The previous worktree was deleted. ${error.message}`);
    }
    try {
      await adapter.queue(() => reconcileWorktreeRoot(adapter, vault, metadataCache, before, previousEntries, handler));
    } catch (rollbackError) {
      throw new Error(`Worktree switch failed (${error.message}); restoring the previous tree also failed (${rollbackError.message}). Restart this vault before editing.`);
    }
    throw new Error(`Worktree switch failed; restored the previous vault. ${error.message}`);
  }
  await metadataCache.workQueue.queue(async () => {});
  return target;
}

async function preserveDeletedWorktreeBuffers(vault, tabs, sourceVault) {
  const recovered = tabs.map(({ leaf, file }) => {
    invariant(typeof leaf.view.editor?.getValue === 'function',
      'The current worktree was deleted. Save open non-text files before switching.');
    return { file, content: leaf.view.editor.getValue() };
  });
  return preserveWorktreeText(vault, recovered, sourceVault);
}

async function preserveWorktreeText(vault, recovered, sourceVault) {
  invariant(recovered.length > 0 && recovered.every(item => typeof item.file === 'string' && typeof item.content === 'string'),
    'Editor backups must contain file paths and text.');
  const configHome = vault.adapter[WORKTREE_ROOT]?.home;
  invariant(configHome && fs.existsSync(configHome), 'Cannot locate a surviving configuration folder for editor recovery.');
  const recoveryDir = path.join(configHome, vault.configDir, 'worktree-recovery');
  await fs.promises.mkdir(recoveryDir, { recursive: true });
  const recoveryFile = path.join(recoveryDir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}.json`);
  await fs.promises.writeFile(recoveryFile, JSON.stringify({ sourceVault, recovered }, null, 2), { flag: 'wx' });
  return recoveryFile;
}

function isHiddenPath(file) {
  return file.split('/').some((part) => part.startsWith('.'));
}

// What each worktree row can show in its bold title and its grey subtitle.
const TITLE_MODES = {
  branch: 'Branch name',
  largest: 'Most-changed file',
  commit: 'Last commit message',
  folder: 'Folder name',
  path: 'Full folder path',
};
const SUBTITLE_MODES = { ...TITLE_MODES, none: 'Nothing' };
const DEFAULT_TITLE = 'branch';
const DEFAULT_SUBTITLE = 'path';

function needsLineCounts(settings) {
  return settings.title === 'largest' || settings.subtitle === 'largest';
}

function branchLabel(row) {
  return row.bare ? '(bare)' : row.branch || `(detached @ ${(row.head || '').slice(0, 8)})`;
}

function matchesWorktree(row, query, settings) {
  const largest = needsLineCounts(settings) ? row.largestChange?.path : null;
  return !query || [branchLabel(row), row.path, row.commitSubject, largest]
    .some(value => value?.toLowerCase().includes(query));
}

// One line describing a worktree. Null means the chosen detail is empty,
// for example a most-changed file in a worktree with no changes.
function worktreeLine(row, mode) {
  invariant(Object.hasOwn(SUBTITLE_MODES, mode), `Unknown worktree line setting: ${mode}`);
  if (mode === 'none') return null;
  if (mode === 'branch') return branchLabel(row);
  if (mode === 'path') return row.path;
  if (mode === 'folder') return path.basename(row.path);
  if (mode === 'largest') return row.largestChange ? path.basename(row.largestChange.path) : null;
  return row.commitSubject || null;
}

// The bold line never goes blank; it falls back to the branch name.
function worktreeTitle(row, mode) {
  invariant(Object.hasOwn(TITLE_MODES, mode), `Unknown worktree title setting: ${mode}`);
  return worktreeLine(row, mode) ?? branchLabel(row);
}

// Hover text for a line: the full detail it may abbreviate, then the folder path.
function worktreeLineHover(row, mode, text) {
  const detail = mode === 'largest' && row.largestChange
    ? `${row.largestChange.path} (${row.largestChange.lines} lines changed)` : text;
  return detail === row.path ? row.path : `${detail}\n${row.path}`;
}

// What a worktree's copy menu offers: [{ label, value }] with empty details left
// out, for example the branch of a detached HEAD.
function worktreeCopyItems(row) {
  invariant(row && typeof row.path === 'string' && row.path, 'A worktree row needs a path to copy.');
  const items = [
    { label: 'Path', value: row.path },
    { label: 'Folder name', value: path.basename(row.path) },
    { label: 'Branch name', value: row.branch },
    { label: 'Commit hash', value: row.head },
    { label: 'Short commit hash', value: row.head?.slice(0, 8) },
    { label: 'Last commit message', value: row.commitSubject },
    { label: 'Most-changed file', value: row.largestChange?.path },
  ];
  return items.filter(item => typeof item.value === 'string' && item.value.length > 0);
}

// ---------------- editor change highlights ----------------

// Above this many edits a region counts as rewritten as a whole, which bounds
// the time and memory of a diff that runs while the user types.
const DIFF_EDIT_LIMIT = 2000;

// Myers diff over two arrays of comparable values. Returns the changed
// regions as [aFrom, aTo, bFrom, bTo], half-open, in order.
function diffSequences(a, b, limit = DIFF_EDIT_LIMIT) {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const n = endA - start;
  const m = endB - start;
  if (!n && !m) return [];
  if (!n || !m) return [[start, endA, start, endB]];
  const max = Math.min(n + m, limit);
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace = [];
  let done = -1;
  for (let d = 0; d <= max && done < 0; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[start + x] === b[start + y]) { x++; y++; }
      v[offset + k] = x;
      if (x >= n && y >= m) { done = d; break; }
    }
    trace.push(v.slice(offset - d, offset + d + 1));
  }
  if (done < 0) return [[start, endA, start, endB]];
  // Walk back from the end, recording each edit as one changed element.
  const edits = []; // [x, y, isInsert] in reverse order
  let x = n;
  let y = m;
  for (let d = done; d > 0; d--) {
    const prev = trace[d - 1];
    const k = x - y;
    const at = (kk) => prev[kk + d - 1];
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const prevK = down ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) { x--; y--; }
    edits.push(down ? [x, y - 1, true] : [x - 1, y, false]);
    x = prevX;
    y = prevY;
  }
  // A deletion removes a[ax] at position by in b; an insertion adds b[by] at
  // position ax in a. Adjacent edits join one region.
  const regions = [];
  for (let i = edits.length - 1; i >= 0; i--) {
    const [ex, ey, insert] = edits[i];
    const ax = start + ex;
    const by = start + ey;
    const last = regions[regions.length - 1];
    if (last && last[1] === ax && last[3] === by) {
      if (insert) last[3]++;
      else last[1]++;
    } else {
      regions.push(insert ? [ax, ax, by, by + 1] : [ax, ax + 1, by, by]);
    }
  }
  return regions;
}

// Logical lines: a final newline ends the last line rather than starting an
// empty one, and empty text has no lines.
function splitLines(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

// Splits prose into words, runs of whitespace and single punctuation marks.
function wordTokens(text) {
  return text.match(/\s+|[\p{L}\p{M}\p{N}_'’]+|[^\s\p{L}\p{M}\p{N}_]/gu) || [];
}

// Character ranges of `oldText` removed and of `newText` inserted, at word
// granularity. Changes separated only by whitespace merge into one range.
// `cost` counts the tokens the diff marked as changed, which bounds its work.
function diffWords(oldText, newText, limit = DIFF_EDIT_LIMIT) {
  const a = wordTokens(oldText);
  const b = wordTokens(newText);
  const offsets = (tokens) => {
    const at = [0];
    for (const token of tokens) at.push(at[at.length - 1] + token.length);
    return at;
  };
  const aAt = offsets(a);
  const bAt = offsets(b);
  invariant(aAt[a.length] === oldText.length && bAt[b.length] === newText.length, 'Word tokens must cover the text.');
  const removed = [];
  const added = [];
  const push = (list, tokens, at, from, to) => {
    while (from < to && /^\s+$/.test(tokens[from])) from++;
    while (to > from && /^\s+$/.test(tokens[to - 1])) to--;
    if (from >= to) return;
    const last = list[list.length - 1];
    if (last && /^\s*$/.test(tokens.slice(last.to, from).join(''))) last.to = to;
    else list.push({ from, to });
  };
  const regions = diffSequences(a, b, limit);
  // A lone insertion or removal needs no search, so it costs almost nothing.
  const searched = !(regions.length === 1 && (regions[0][0] === regions[0][1] || regions[0][2] === regions[0][3]));
  let cost = 0;
  for (const [aFrom, aTo, bFrom, bTo] of regions) {
    push(removed, a, aAt, aFrom, aTo);
    push(added, b, bAt, bFrom, bTo);
    if (searched) cost += aTo - aFrom + bTo - bFrom;
  }
  const chars = (list, at) => list.map(({ from, to }) => [at[from], at[to]]);
  return { removed: chars(removed, aAt), added: chars(added, bAt), cost: Math.max(cost, 1) };
}

// Line-level changes from `baseText` to `text`. Each hunk names its lines in
// the new text (0-based, half-open) and keeps the old lines it replaced:
//   add: new lines only; del: old lines only, shown at the boundary before
//   line `from`; mod: old lines rewritten as new ones.
function diffHunks(baseText, text) {
  const oldLines = splitLines(baseText);
  const newLines = splitLines(text);
  // Line identity by integer keeps the inner loop cheap.
  const ids = new Map();
  const key = (line) => { let id = ids.get(line); if (id === undefined) ids.set(line, id = ids.size); return id; };
  const a = oldLines.map(key);
  const b = newLines.map(key);
  const hunks = [];
  for (const [aFrom, aTo, bFrom, bTo] of diffSequences(a, b)) {
    const kind = aFrom === aTo ? 'add' : bFrom === bTo ? 'del' : 'mod';
    hunks.push({ kind, from: bFrom, to: bTo, oldFrom: aFrom, oldLines: oldLines.slice(aFrom, aTo) });
  }
  return hunks;
}

// Splits a rewritten block's inserted word ranges by line. A line that is
// mostly new reads better as one added line than as a patchwork of words;
// lines without text have nothing to mark. Returns one entry per line:
//   { kind: 'blank' | 'new' | 'edited', words: [[from, to], ...] }
// with word offsets relative to the line.
function lineHighlights(lines, added) {
  const visible = (text) => text.replace(/\s+/g, '').length;
  let start = 0;
  return lines.map((line) => {
    const end = start + line.length;
    const words = [];
    for (const [from, to] of added) {
      const a = Math.max(from, start);
      const b = Math.min(to, end);
      if (a < b) words.push([a - start, b - start]);
    }
    start = end + 1;
    const total = visible(line);
    if (!total) return { kind: 'blank', words: [] };
    const changed = words.reduce((sum, [a, b]) => sum + visible(line.slice(a, b)), 0);
    return changed / total > 0.6 ? { kind: 'new', words: [] } : { kind: 'edited', words };
  });
}

// Word diffs share one budget per refresh so heavy rewrites cannot stall
// typing; blocks past it are marked as rewritten whole.
const WORD_DIFF_BUDGET = 4000;
const WORD_DIFF_HUNK_LIMIT = 400;

// Line highlights for each hunk, one entry per new line, and none for
// removals. Records the removed words of an edited hunk on the hunk.
function highlightHunks(hunks, newLines) {
  let budget = WORD_DIFF_BUDGET;
  return hunks.map((hunk) => {
    const lines = newLines.slice(hunk.from, hunk.to);
    if (hunk.kind === 'mod' && budget > 0) {
      const words = diffWords(hunk.oldLines.join('\n'), lines.join('\n'), Math.min(budget, WORD_DIFF_HUNK_LIMIT));
      budget -= Math.min(words.cost, WORD_DIFF_HUNK_LIMIT); // The cap bounds the search.
      hunk.removedWords = words.removed;
      return lineHighlights(lines, words.added);
    }
    return lines.map((text) => ({ kind: text.trim() ? 'new' : 'blank', words: [] }));
  });
}

const ALIGNMENT_ROW = /^(?=.*\|)[\s|:-]+$/;

// Marks for rendered blocks, each covering lines from..to (0-based,
// half-open), in document order without overlaps. Returns one entry per block:
//   { bar: 'add' | 'mod' | null, above, below, hunks }
// `above` and `below` flag text removed beside the block. A block is 'add'
// when all of its text is new, and 'mod' when only part of it is.
function blockMarks(blocks, hunks, highlights, newLines) {
  invariant(hunks.length === highlights.length, 'Each hunk needs its line highlights.');
  invariant(blocks.every((b, i) => b.from < b.to && b.to <= newLines.length && (!i || blocks[i - 1].to <= b.from)),
    'Rendered blocks must be ordered, separate and inside the note.');
  const marks = blocks.map(() => ({ bar: null, above: false, below: false, hunks: [] }));
  const kinds = new Map(); // changed line with text -> 'new' | 'edited'
  hunks.forEach((hunk, i) => highlights[i].forEach(({ kind }, k) => { if (kind !== 'blank') kinds.set(hunk.from + k, kind); }));
  const changedLines = (from, to) => {
    const found = [];
    for (let n = from; n < to; n++) if (kinds.has(n)) found.push(kinds.get(n));
    return found;
  };
  for (const hunk of hunks) {
    let shown = false;
    blocks.forEach((block, i) => {
      if (!changedLines(Math.max(block.from, hunk.from), Math.min(block.to, hunk.to)).length) return;
      marks[i].hunks.push(hunk);
      shown = true;
    });
    // Mark removed text at the block after it. Blank lines and a table's
    // alignment row render nothing, so changing only those removes no text.
    const removed = hunk.oldLines.some((line) => line.trim() && !ALIGNMENT_ROW.test(line));
    if (shown || !removed || !blocks.length) continue;
    const next = blocks.findIndex((block) => block.to > hunk.from);
    const mark = marks[next === -1 ? blocks.length - 1 : next];
    if (next === -1) mark.below = true;
    else if (blocks[next].from >= hunk.from) mark.above = true;
    else mark.bar = 'mod'; // Lines removed from inside the block.
    mark.hunks.push(hunk);
  }
  blocks.forEach((block, i) => {
    const changed = changedLines(block.from, block.to);
    if (!changed.length || marks[i].bar) return;
    const written = newLines.slice(block.from, block.to).filter((line) => line.trim()).length;
    marks[i].bar = changed.length === written && changed.every((kind) => kind === 'new') ? 'add' : 'mod';
  });
  return marks;
}

if (!obsidian) {
  module.exports = {
    diffSequences, diffWords, diffHunks, lineHighlights, highlightHunks, blockMarks, splitLines,
    git, parseNameStatus, parseStatusZ, unionChanges, readWorktreeFile,
    resolveWorktreeVault, isHiddenPath, preserveDeletedWorktreeBuffers,
    scanWorktreeVault, rebaseWorktreeVault, worktreeLine, worktreeTitle, worktreeCopyItems, parseNumstat, largestChange,
  };
  return;
}

// ---------------- Obsidian layer ----------------

const { Plugin, ItemView, PluginSettingTab, Setting, SuggestModal, Events, MarkdownRenderer, MarkdownRenderChild, Menu, Notice, setIcon, addIcon } = obsidian;
const { StateField, StateEffect, RangeSet } = require('@codemirror/state');
const { EditorView, Decoration, ViewPlugin, GutterMarker, gutter } = require('@codemirror/view');

const EDITOR_DIFF_MODES = {
  highlight: 'Marks, plus text highlights while editing',
  gutter: 'Marks only',
  off: 'Off',
};
const DEFAULT_EDITOR_DIFF = 'highlight';

// What an editor compares with: { key, text, label, mode } or null for none.
const setDiffBase = StateEffect.define();
const setDiffResult = StateEffect.define();

const diffField = StateField.define({
  create: () => ({ base: null, hunks: [], decorations: Decoration.none, markers: RangeSet.empty }),
  update(value, tr) {
    let next = value;
    for (const effect of tr.effects) {
      if (effect.is(setDiffBase)) {
        next = { ...next, base: effect.value };
        if (!effect.value) next = { ...next, hunks: [], decorations: Decoration.none, markers: RangeSet.empty };
      } else if (effect.is(setDiffResult)) {
        next = { ...next, ...effect.value };
      }
    }
    // Keep marks on their text while the next diff waits for typing to pause.
    if (tr.docChanged && next === value) {
      next = { ...next, decorations: next.decorations.map(tr.changes), markers: next.markers.map(tr.changes) };
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
});

// One gutter mark: a bar for added or edited lines, and notches where lines
// were removed just above or below.
class DiffMarker extends GutterMarker {
  constructor(spec) {
    super();
    this.spec = spec;
    this.key = JSON.stringify(spec);
  }

  eq(other) { return other.key === this.key; }

  toDOM() { return diffMarkEl(this.spec); }
}

function diffMarkEl({ bar, start, end, above, below }) {
  const el = document.createElement('div');
  el.className = 'worktree-diff-mark';
  if (bar) {
    const barEl = el.createDiv({ cls: `worktree-diff-bar is-${bar}` });
    barEl.toggleClass('is-start', start);
    barEl.toggleClass('is-end', end);
  }
  if (above) el.createDiv({ cls: 'worktree-diff-notch is-above' });
  if (below) el.createDiv({ cls: 'worktree-diff-notch is-below' });
  return el;
}

const lineDecorations = {
  new: Decoration.line({ class: 'worktree-line-add' }),
  edited: Decoration.line({ class: 'worktree-line-mod' }),
};
const wordDecoration = Decoration.mark({ class: 'worktree-word-add' });

// Builds decorations and gutter markers for hunks against the current doc.
function diffDisplay(doc, hunks, mode) {
  const decorations = [];
  const marks = new Map(); // line number -> marker spec
  const mark = (lineNo, update) => marks.set(lineNo, { ...marks.get(lineNo), ...update });
  const highlights = highlightHunks(hunks, doc.toString().split('\n'));
  hunks.forEach((hunk, h) => {
    if (hunk.kind === 'del') {
      // Mark the boundary where the removed lines used to be.
      if (hunk.from < doc.lines) mark(hunk.from + 1, { above: true });
      else mark(doc.lines, { below: true });
      return;
    }
    highlights[h].forEach(({ kind, words }, i, perLine) => {
      const n = hunk.from + 1 + i;
      const from = doc.line(n).from;
      if (mode === 'highlight' && kind !== 'blank') {
        decorations.push(lineDecorations[kind].range(from));
        for (const [a, b] of words) decorations.push(wordDecoration.range(from + a, from + b));
      }
      // Blank lines keep the bar of the change around them.
      const bar = kind === 'edited' || (kind === 'blank' && hunk.kind === 'mod') ? 'mod' : 'add';
      mark(n, { bar, start: i === 0, end: i === perLine.length - 1 });
    });
  });
  const markers = [...marks.entries()].sort((a, b) => a[0] - b[0])
    .map(([n, spec]) => new DiffMarker(spec).range(doc.line(n).from));
  return { hunks, decorations: Decoration.set(decorations, true), markers: RangeSet.of(markers) };
}

// Hunks a gutter mark covering lines first..last (1-based) stands for, in
// document order. Rendered tables and other block widgets span several lines.
function hunksAtLines(hunks, first, last, lines) {
  const from = first - 1;
  const to = last - 1;
  return hunks.filter((h) => h.kind === 'del'
    ? (h.from >= from && h.from <= to) || (h.from >= lines && to === lines - 1)
    : h.from <= to && h.to > from);
}

// One mark for a block widget, such as a rendered table, that hides the
// markers of the lines inside it.
function widgetMarker(view, block) {
  const { hunks, base } = view.state.field(diffField);
  if (!base || !hunks.length) return null;
  const doc = view.state.doc;
  const first = doc.lineAt(block.from).number;
  const found = hunksAtLines(hunks, first, doc.lineAt(block.to).number, doc.lines);
  if (!found.length) return null;
  const spec = {};
  if (found.some((h) => h.kind === 'mod')) spec.bar = 'mod';
  else if (found.some((h) => h.kind === 'add')) spec.bar = 'add';
  if (spec.bar) Object.assign(spec, { start: true, end: true });
  if (found.some((h) => h.kind === 'del' && h.from === first - 1)) spec.above = true;
  if (found.some((h) => h.kind === 'del' && h.from > first - 1)) spec.below = true;
  return new DiffMarker(spec);
}

const POPOVER_LINES = 12;

// `owner` is the editor or rendered section the popover describes.
class DiffPopover {
  constructor() { this.el = null; this.key = null; this.owner = null; }

  // `top` and `bottom` bound the marked text and `left` is the popover's edge,
  // all in the window of `doc`. Pop-out windows have their own document.
  show(owner, hunks, base, { top, bottom, left, doc }) {
    const key = hunks.map((h) => `${h.kind}:${h.from}:${h.to}`).join() + `@${Math.round(top)}`;
    if (this.el && this.owner === owner && this.key === key) return;
    this.hide();
    this.owner = owner;
    this.key = key;
    const el = this.el = doc.body.createDiv({ cls: 'worktree-diff-popover' });
    for (const hunk of hunks) {
      const section = el.createDiv({ cls: 'worktree-diff-popover-section' });
      const lines = hunk.kind === 'add' ? hunk.to - hunk.from : hunk.oldLines.length;
      const noun = lines === 1 ? 'line' : 'lines';
      section.createDiv({ cls: 'worktree-diff-popover-title', text:
        hunk.kind === 'add' ? `${lines} ${noun} added since ${base.label}` :
        hunk.kind === 'del' ? `${lines} ${noun} removed since ${base.label}` : `Changed since ${base.label}. It was:` });
      if (hunk.kind !== 'add') this.renderOld(section, hunk);
    }
    // Sit above a change so its new text stays readable, or below it when it
    // starts near the top of the window. Removed text opens below its notch.
    const height = el.offsetHeight;
    const above = top - height - 6;
    const winHeight = doc.defaultView.innerHeight;
    const y = hunks.some((h) => h.kind !== 'del') && above >= 8 ? above : Math.min(bottom + 6, winHeight - height - 8);
    el.style.left = `${Math.round(left)}px`;
    el.style.top = `${Math.max(8, Math.round(y))}px`;
  }

  // The old text with removed words struck through, cut to a few lines.
  renderOld(section, hunk) {
    const body = section.createDiv({ cls: 'worktree-diff-popover-old' });
    const old = hunk.oldLines.slice(0, POPOVER_LINES).join('\n');
    const removed = hunk.kind === 'mod' && hunk.removedWords ? hunk.removedWords : [[0, old.length]];
    let at = 0;
    for (const [from, to] of removed) {
      if (from >= old.length) break;
      if (from > at) body.appendText(old.slice(at, from));
      body.createSpan({ cls: 'worktree-word-del', text: old.slice(from, Math.min(to, old.length)) });
      at = Math.min(to, old.length);
    }
    if (at < old.length) body.appendText(old.slice(at));
    const more = hunk.oldLines.length - POPOVER_LINES;
    if (more > 0) section.createDiv({ cls: 'worktree-diff-popover-more', text: `… ${more} more ${more === 1 ? 'line' : 'lines'}` });
  }

  hide(owner) {
    if (owner && owner !== this.owner) return;
    this.el?.remove();
    this.el = null;
    this.key = null;
    this.owner = null;
  }
}

function editorDiffExtension() {
  const popover = new DiffPopover();
  const highlighter = ViewPlugin.fromClass(class {
    constructor(view) {
      this.view = view;
      this.timer = null;
      // Scrolling moves the marks out from under a fixed popover.
      this.onScroll = () => popover.hide(view);
      view.scrollDOM.addEventListener('scroll', this.onScroll, { passive: true });
      this.schedule(0);
    }

    update(update) {
      const before = update.startState.field(diffField).base;
      const after = update.state.field(diffField).base;
      // A popover would describe text, a base or hunks that are gone.
      if (before !== after || update.docChanged ||
          update.startState.field(diffField).hunks !== update.state.field(diffField).hunks) popover.hide(this.view);
      if (before !== after) this.schedule(0);
      else if (update.docChanged && after) this.schedule(200);
    }

    schedule(delay) {
      window.clearTimeout(this.timer);
      this.timer = window.setTimeout(() => this.compute(), delay);
    }

    compute() {
      this.timer = null;
      const { base } = this.view.state.field(diffField);
      if (!base) return;
      const doc = this.view.state.doc;
      const display = diffDisplay(doc, diffHunks(base.text, doc.toString()), base.mode);
      this.view.dispatch({ effects: setDiffResult.of(display) });
    }

    destroy() {
      window.clearTimeout(this.timer);
      this.view.scrollDOM.removeEventListener('scroll', this.onScroll);
      popover.hide(this.view);
    }
  });
  const hover = (view, block, event) => {
    const state = view.state.field(diffField);
    const target = event.target.closest?.('.worktree-diff-mark');
    // Hunks are stale while a diff waits for typing to pause.
    if (!state.base || !target || view.plugin(highlighter)?.timer) { popover.hide(view); return false; }
    const doc = view.state.doc;
    const hunks = hunksAtLines(state.hunks, doc.lineAt(block.from).number, doc.lineAt(block.to).number, doc.lines);
    if (hunks.length) {
      popover.show(view, hunks, state.base, { top: block.top + view.documentTop, bottom: block.bottom + view.documentTop,
        left: event.currentTarget.getBoundingClientRect().right + 12, doc: view.dom.ownerDocument });
    } else popover.hide(view);
    return false;
  };
  return [
    diffField,
    highlighter,
    // Editors without a base, such as other plugins' editors, keep no gutter.
    EditorView.editorAttributes.from(diffField, (value) => (value.base ? { class: 'worktree-has-diff' } : {})),
    gutter({
      class: 'worktree-diff-gutter',
      markers: (view) => view.state.field(diffField).markers,
      // Block widget marks come from the hunks, which can change while the
      // line markers stay the same.
      lineMarkerChange: (update) => update.startState.field(diffField).hunks !== update.state.field(diffField).hunks,
      widgetMarker: (view, widget, block) => widgetMarker(view, block),
      domEventHandlers: { mousemove: hover, mouseleave: (view) => { popover.hide(view); return false; } },
    }),
  ];
}

// ---------------- Reading view change marks ----------------

function sectionContent(sectionEl) {
  return [...sectionEl.children].find((child) => !child.matches('.worktree-reading-marks'));
}

// Whether a list item has content of its own after a nested list. Obsidian only
// reports where items start, so its lines can't be told from the nested items'.
function continuesAfterList(li) {
  const nodes = [...li.childNodes];
  const isList = (node) => node.nodeType === 1 && node.matches('ul, ol');
  const first = nodes.findIndex(isList);
  return first !== -1 && nodes.slice(first).some((node) => (node.nodeType === 1 ? !isList(node) : node.textContent.trim()));
}

// The blocks of a rendered section that carry their own mark: each item of a
// list, each row of a table, or the section as a whole. `el` is what the mark
// sits beside, up to `until` when a nested list follows an item's own text.
function sectionBlocks(sectionEl, { lineStart, lineEnd }, lineCount) {
  const content = sectionContent(sectionEl);
  // Obsidian adds the list of footnotes and an empty last section after the
  // text. The footnotes' own lines are separate sections that render nothing.
  if (lineStart >= lineCount || content?.matches('section.footnotes')) return [];
  const whole = [{ from: lineStart, to: Math.min(lineEnd + 1, lineCount), el: sectionEl, until: null }];
  if (content?.matches('ul, ol')) {
    // Obsidian numbers each item's first line from the start of its section.
    const items = [...content.querySelectorAll('li[data-line]')].filter((li) => li.closest('.internal-embed') === sectionEl.closest('.internal-embed'));
    const starts = items.map((li) => lineStart + Number(li.dataset.line));
    const valid = items.length && starts[0] === lineStart &&
      starts.every((n, i) => Number.isInteger(n) && n <= lineEnd && (!i || n > starts[i - 1]));
    if (!valid) return whole;
    const blocks = [];
    items.forEach((el, i) => {
      const last = blocks[blocks.length - 1];
      const to = starts[i + 1] ?? lineEnd + 1;
      // An item with content after its nested list shares one mark with that list.
      if (last && !last.until && last.el.contains(el)) last.to = to;
      else blocks.push({ from: starts[i], to, el,
        until: continuesAfterList(el) ? null : [...el.children].find((child) => child.matches('ul, ol')) || null });
    });
    return blocks;
  }
  const table = content?.matches('table') ? content : null;
  // Every row is one line, after the delimiter line below the header.
  if (table && table.rows.length === lineEnd - lineStart) {
    return [...table.rows].map((el, i) => ({ from: lineStart + (i && i + 1), to: lineStart + (i ? i + 2 : 1), el, until: null }));
  }
  return whole;
}

// Where a block sits in the window, without a nested list, or null while
// Obsidian keeps its section detached or a fold hides it.
function blockRect({ el, until }) {
  const { top, bottom, width, height } = el.getBoundingClientRect();
  if (!height) return null;
  const nested = until?.getBoundingClientRect();
  return { top, bottom: nested?.height ? nested.top : bottom, width };
}

// Tracks one rendered section for as long as Obsidian keeps it.
class ReadingSection extends MarkdownRenderChild {
  constructor(el, context, marks) {
    super(el);
    this.context = context;
    this.marks = marks;
    this.items = []; // { block, mark, previous, continues }
    this.overlay = null;
    this.key = '';
  }

  onload() { this.marks.track(this); }
  onunload() { this.marks.untrack(this); }

  // Draws the marks in one layer over the section, leaving its content alone.
  draw(items, base) {
    this.items = items;
    this.base = base;
    const key = JSON.stringify(items.map(({ mark, previous, continues }) => [mark.bar, mark.above, mark.below, !!previous, continues]));
    if (!items.length) return this.clear();
    if (this.overlay && this.key === key) return this.place();
    this.clear();
    this.items = items;
    this.key = key;
    this.containerEl.addClass('worktree-has-marks');
    // First, because Obsidian and themes style a section's last child.
    this.overlay = this.containerEl.createDiv({ cls: 'worktree-reading-marks', attr: { 'aria-hidden': 'true' }, prepend: true });
    items.forEach(({ mark, previous, continues }, i) => {
      const row = this.overlay.createDiv({ cls: 'worktree-reading-mark' });
      const markEl = diffMarkEl({ ...mark, start: !previous, end: !continues });
      row.appendChild(markEl);
      markEl.addEventListener('mouseenter', () => this.marks.hover(this, i, markEl));
      markEl.addEventListener('mouseleave', () => this.marks.popover.hide(this));
    });
    this.marks.resizes.observe(this.containerEl); // Places the marks once the section has a size.
    this.place();
  }

  // Obsidian detaches sections far from the viewport, and folding hides items.
  place() {
    if (!this.overlay) return;
    const section = this.containerEl.getBoundingClientRect();
    if (!section.height) return;
    this.items.forEach(({ block, previous }, i) => {
      const row = this.overlay.children[i];
      const rect = blockRect(block);
      row.toggleClass('is-hidden', !rect);
      if (!rect) return;
      row.style.top = `${rect.top - section.top}px`;
      row.style.height = `${rect.bottom - rect.top}px`;
      // A table can be narrower than the text, or wider and scroll sideways.
      if (block.el.matches('tr')) row.style.width = `${rect.width}px`;
      // One change across several blocks gets one unbroken bar.
      const before = previous && blockRect(previous);
      if (before) row.querySelector('.worktree-diff-bar').style.top = `${Math.min(0, before.bottom - rect.top)}px`;
    });
  }

  clear() {
    this.marks.popover.hide(this);
    if (!this.overlay) return;
    this.marks.resizes.unobserve(this.containerEl);
    this.overlay.remove();
    this.overlay = null;
    this.containerEl.removeClass('worktree-has-marks');
    this.items = [];
    this.key = '';
  }
}

// Change marks for notes open in Reading view. The renderer reports the source
// lines of each section, so marks follow the same line diff as the editor.
class ReadingMarks {
  constructor() {
    this.documents = new Map(); // docId -> { sections, file, base, diff, timer, cost }
    this.popover = new DiffPopover();
    this.byElement = new WeakMap();
    this.resizes = new ResizeObserver((entries) => {
      // The next section's bar can reach up to this one.
      for (const { target } of entries) for (const el of [target, target.nextElementSibling]) this.byElement.get(el)?.place();
    });
    // Obsidian moves the sections it already rendered when an edit only
    // reorders them, which tracks no new section.
    this.moves = new MutationObserver(() => {
      for (const [docId, entry] of this.documents) if (this.isStale(entry)) this.schedule(docId);
    });
    this.onScroll = () => this.popover.hide();
  }

  // Whether the note was rendered with other text since the last diff.
  isStale({ diff, sections }) {
    if (!diff) return false;
    for (const { context, containerEl } of sections) {
      const info = context.getSectionInfo(containerEl);
      if (info) return info.text !== diff.text;
    }
    return false;
  }

  process(el, context) {
    // Sections of a reading view know their lines. Other rendered Markdown,
    // such as a tooltip or this plugin's previews, does not.
    if (context.docId && context.getSectionInfo(el)) context.addChild(new ReadingSection(el, context, this));
  }

  document(docId) {
    if (!this.documents.has(docId)) this.documents.set(docId, { sections: new Set(), file: null, base: null, diff: null, timer: null, cost: 0 });
    return this.documents.get(docId);
  }

  track(section) {
    this.document(section.context.docId).sections.add(section);
    this.byElement.set(section.containerEl, section);
    this.schedule(section.context.docId);
  }

  untrack(section) {
    section.clear();
    const { docId } = section.context;
    const entry = this.documents.get(docId);
    if (!entry) return;
    entry.sections.delete(section);
    // Embeds and closed notes leave nothing behind.
    if (entry.sections.size || entry.file) this.schedule(docId);
    else this.forget(docId);
  }

  forget(docId) {
    window.clearTimeout(this.documents.get(docId)?.timer);
    this.documents.delete(docId);
  }

  // Long notes render in batches. Waiting ten times as long as the last draw
  // took marks the first screen at once and keeps drawing a small share of
  // the work.
  schedule(docId) {
    const entry = this.documents.get(docId);
    if (entry.timer) return;
    entry.timer = window.setTimeout(() => {
      entry.timer = null;
      const start = performance.now();
      this.draw(entry);
      entry.cost = performance.now() - start;
    }, Math.min(20 + 10 * entry.cost, 1000));
  }

  // `views` lists the open notes: Map of docId -> { file, base, el }.
  setBases(views) {
    this.moves.disconnect();
    for (const [docId, { file, base, el }] of views) {
      const sizer = el.querySelector('.markdown-preview-sizer');
      if (sizer) this.moves.observe(sizer, { childList: true });
      const entry = this.document(docId);
      if (entry.file === file && entry.base === base) continue;
      window.clearTimeout(entry.timer); // Show a new note, base or setting now.
      Object.assign(entry, { file, base, timer: null, cost: 0 });
      this.schedule(docId);
    }
    for (const [docId, entry] of this.documents) {
      if (views.has(docId) || !entry.file) continue;
      Object.assign(entry, { file: null, base: null });
      if (entry.sections.size) this.schedule(docId);
      else this.forget(docId);
    }
  }

  draw(entry) {
    const found = [];
    for (const section of entry.sections) {
      const info = entry.base && section.context.sourcePath === entry.file ? section.context.getSectionInfo(section.containerEl) : null;
      if (info) found.push({ section, info });
      else section.clear();
    }
    if (!found.length) {
      entry.diff = null;
      return;
    }
    const { base } = entry;
    const { text } = found[0].info;
    if (entry.diff?.text !== text || entry.diff.base !== base) {
      // An open popover would describe changes that are gone.
      if (entry.sections.has(this.popover.owner)) this.popover.hide();
      const lines = splitLines(text);
      const hunks = diffHunks(base.text, text);
      entry.diff = { text, base, lines, hunks, highlights: highlightHunks(hunks, lines) };
    }
    const { lines, hunks, highlights } = entry.diff;
    const blocks = found.flatMap(({ section, info }) => sectionBlocks(section.containerEl, info, lines.length).map((block) => ({ ...block, section })))
      .sort((a, b) => a.from - b.from);
    const marks = blockMarks(blocks, hunks, highlights, lines);
    const items = new Map(found.map(({ section }) => [section, []]));
    const joined = (i) => !!marks[i - 1]?.bar && !!marks[i]?.bar && marks[i].hunks.some((hunk) => marks[i - 1].hunks.includes(hunk));
    marks.forEach((mark, i) => {
      if (!mark.hunks.length) return;
      items.get(blocks[i].section).push({ block: blocks[i], mark, previous: joined(i) ? blocks[i - 1] : null, continues: joined(i + 1) });
    });
    for (const [section, list] of items) section.draw(list, base);
  }

  hover(section, i, markEl) {
    const { mark } = section.items[i];
    const rect = markEl.getBoundingClientRect();
    const doc = markEl.ownerDocument;
    this.popover.show(section, mark.hunks, section.base, { top: rect.top, bottom: rect.bottom, left: rect.right + 12, doc });
    // Scrolling moves the marks out from under a fixed popover.
    doc.addEventListener('scroll', this.onScroll, { capture: true, passive: true, once: true });
  }

  destroy() {
    for (const [docId, entry] of [...this.documents]) {
      for (const section of entry.sections) section.clear();
      this.forget(docId);
    }
    this.resizes.disconnect();
    this.moves.disconnect();
  }
}

const ICON_ID = 'worktree-switcher';
const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100" viewBox="0 0 100 100">
  <g fill="none" stroke="currentColor" stroke-width="7" stroke-linecap="round" stroke-linejoin="round">
    <path d="M20 18v70M80 12v70"/>
    <circle cx="20" cy="12" r="6"/>
    <circle cx="80" cy="88" r="6"/>
    <path d="M29 37h42m-12-11 12 11-12 11M71 63H29m12-11-12 11 12 11"/>
  </g>
</svg>`;

const VIEW_TYPE = 'worktree-switcher-view';
const FILE_VIEW_TYPE = 'worktree-switcher-file-view';
const POLL_MS = 4000;
const UNTRACKED_COUNT_LIMIT = 5 * 1024 * 1024; // Larger untracked files count as 0 lines.

// Limit concurrent disk scans. Drain the workers before
// another refresh can start, even if one checkout fails.
async function mapWorktrees(rows, load) {
  const results = new Map();
  let next = 0;
  let failure;
  async function worker() {
    while (next < rows.length && !failure) {
      const i = next++;
      try { results.set(rows[i], await load(rows[i])); }
      catch (error) { failure = error; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, rows.length) }, worker));
  if (failure) throw failure;
  return results;
}

function rowSlice(row) {
  return JSON.stringify([row.identity, row.changes, row.diffTarget, row.largestChange]);
}

class WorktreeStore extends Events {
  constructor(plugin) {
    super();
    this.plugin = plugin;
    this.subscribers = 0;
    this.intervalId = null;
    this.state = null;
    this.slices = new Map();
    this.staleSince = null;
    this.listError = null;
    this.detailError = null;
    this.repositoryPath = null;
    this.baseShaCache = new Map(); // `${wtHead}:${mainHead}` -> merge-base sha
    this.commitInfoCache = new Map(); // headSha -> { ts: commit time ms, subject }
    this.untrackedLineCache = new Map(); // `${file}:${mtimeMs}:${size}` -> line count
  }

  repoPath() {
    const configured = this.plugin.settings.repoPath.trim();
    return configured || this.repositoryPath || this.plugin.app.vault.adapter.getBasePath();
  }

  get lastError() { return this.listError || this.detailError; }

  // Returns the changes with `lines` = added + deleted lines. Untracked files
  // have no diff, so every line counts as added; binary files count as 0 and
  // symlinks as 1, as in Git. `keep` applies the hidden-file setting.
  async countChangedLines(worktree, diffTarget, changes, seen, keep) {
    const diffLines = changes.some(change => change.status !== '?')
      ? parseNumstat(await git(worktree, ['diff', '--numstat', '-z', diffTarget])) : new Map();
    const counted = [];
    for (const change of changes) {
      if (change.status !== '?') {
        // Name-status can list a path with no line diff, e.g. a rewrite that
        // only changes line endings Git normalizes. Malformed output still throws.
        counted.push({ ...change, lines: diffLines.get(change.path) ?? 0 });
        continue;
      }
      // Git status collapses a new folder to `dir/`; score the files inside it.
      const files = change.path.endsWith('/')
        ? parseUntracked(await git(worktree, ['status', '--porcelain', '-z', '--untracked-files=all', '--', `:(literal)${change.path}`]))
          .map((entry) => entry.path).filter(keep)
        : [change.path];
      for (const file of files) {
        const lines = await this.untrackedLines(path.join(worktree, file), seen);
        if (lines != null) counted.push({ status: '?', path: file, lines });
      }
    }
    return counted;
  }

  // Null leaves the file out of the ranking: it was deleted after git status,
  // or it cannot be read. Neither should break the rest of the panel.
  async untrackedLines(file, seen) {
    const skip = (error) => {
      if (error.code === 'ENOENT') return null;
      if (error.code === 'EACCES' || error.code === 'EPERM') {
        console.warn(`Worktree Switcher cannot read ${file} to count its lines: ${error.message}`);
        return null;
      }
      throw error;
    };
    let stat;
    try { stat = await fs.promises.lstat(file); } catch (error) { return skip(error); }
    if (stat.isSymbolicLink()) return 1; // Never read through a link.
    if (!stat.isFile() || stat.size > UNTRACKED_COUNT_LIMIT) return 0;
    const key = `${file}:${stat.mtimeMs}:${stat.size}`;
    seen.add(key);
    if (!this.untrackedLineCache.has(key)) {
      let data;
      try { data = await fs.promises.readFile(file); } catch (error) { return skip(error); }
      let lines = 0;
      if (!data.subarray(0, 8000).includes(0)) { // Git's binary test.
        for (const byte of data) if (byte === 10) lines++;
        if (data.length && data[data.length - 1] !== 10) lines++;
      }
      this.untrackedLineCache.set(key, lines);
    }
    return this.untrackedLineCache.get(key);
  }

  // The plugin keeps one subscription for deletion checks. Only open views
  // need to poll for changes inside each checkout.
  acquire() {
    if (++this.subscribers === 1) {
      // A slow diff must not delay recovery from a deleted worktree.
      this.intervalId = window.setInterval(() =>
        this.refresh({ details: this.subscribers > 1 && !this.refreshPromise }), POLL_MS);
      this.plugin.registerInterval(this.intervalId);
    } else if (this.subscribers === 2) {
      this.refresh();
    }
  }

  release() { this.subscribers = Math.max(0, this.subscribers - 1); if (this.subscribers === 0) this.stop(); }

  stop() {
    if (this.intervalId) { window.clearInterval(this.intervalId); this.intervalId = null; }
  }

  // Pickers and switches need a fresh list even while a diff is running.
  async refresh({ details = true } = {}) {
    if (!details) return this.refreshOnce(false);
    const settings = this.plugin.settings;
    const key = JSON.stringify([settings.repoPath, settings.showHiddenFiles, needsLineCounts(settings)]);
    if (this.refreshPromise) {
      if (key === this.refreshKey) return this.refreshPromise;
      // A settings change needs a scan using the new options.
      await this.refreshPromise;
      if (!this.plugin.unloaded) return this.refresh();
      return;
    }
    this.refreshKey = key;
    this.refreshPromise = this.refreshOnce(true);
    try { await this.refreshPromise; } finally { this.refreshPromise = null; }
  }

  async refreshOnce(details) {
    let state;
    try {
      this.listPromise ??= this.refreshList().finally(() => { this.listPromise = null; });
      state = await this.listPromise;
      if (this.plugin.unloaded) return;
      // Switching rechecks the list, so release the list promise first.
      await this.plugin.autoSwitchDeletedWorktree?.();
      if (!details || this.plugin.unloaded) return;

      const untrackedSeen = new Set();
      const settings = { ...this.plugin.settings };
      state = this.state;
      let pending = state.worktrees;
      // An unchanged checkout keeps its row object across list polls. Match
      // by object so a late result cannot restore a removed or replaced row.
      // Retry moved heads once. Further changes wait for the next poll.
      for (let pass = 0; pass < 2 && pending.length; pass++) {
        const results = await mapWorktrees(pending, row => {
          if (this.plugin.unloaded) return null;
          return this.loadChanges(row, state, settings, untrackedSeen);
        });
        if (this.plugin.unloaded || state.repo !== this.state.repo) return;
        const rows = [];
        const retry = [];
        for (const row of this.state.worktrees) {
          const baseMoved = !row.isMain && row.branch && state.main.head !== this.state.main.head;
          if (baseMoved || !results.has(row)) {
            rows.push(row);
            if (pass === 0) retry.push(row);
          } else {
            const updated = results.get(row);
            if (updated) rows.push(updated); // May have been deleted during a query.
          }
        }
        invariant(rows.some(row => row.path === this.state.main.path), 'The main checkout is unavailable.');
        this.publish({ ...this.state, worktrees: rows }, true);
        state = this.state;
        pending = retry;
      }
      for (const key of this.untrackedLineCache.keys()) if (!untrackedSeen.has(key)) this.untrackedLineCache.delete(key);
    } catch (e) {
      if (this.plugin.unloaded || (state && state.repo !== this.state.repo)) return;
      this.staleSince = this.staleSince || Date.now();
      if (state) this.detailError = e;
      else this.listError = e;
      this.trigger('presence');
    }
  }

  async refreshList() {
    const configured = this.plugin.settings.repoPath;
    const repo = this.repoPath();
    const wts = parseWorktrees(await git(repo, ['worktree', 'list', '--porcelain']));
    invariant(wts.length, 'No worktrees found.');
    const main = wts[0];
    // Git registrations can outlive external folder deletion.
    const present = wts.filter(wt => !wt.prunable &&
      fs.existsSync(wt === main || wt.bare ? wt.path : path.join(wt.path, '.git')));
    invariant(present[0] === main, 'The main checkout is unavailable.');
    if (configured !== this.plugin.settings.repoPath) return this.refreshList();
    this.repositoryPath = main.path;
    const [creationTimes] = await Promise.all([
      mapWorktrees(present, wt => wt === main || wt.bare ? null : linkedWorktreeCreationTime(wt.path)),
      this.loadCommits(main.path, present),
    ]);
    if (this.plugin.unloaded) return;
    if (configured !== this.plugin.settings.repoPath) return this.refreshList();

    const previous = new Map(this.state?.worktrees.map(row => [row.path, row]));
    const rows = present.map(wt => {
      const createdTs = creationTimes.get(wt);
      const identity = JSON.stringify([wt, createdTs]);
      const old = previous.get(wt.path);
      if (old?.identity === identity) return old;
      const commit = this.commitInfoCache.get(wt.head);
      const keep = wt.branch && old?.branch === wt.branch && old.createdTs === createdTs ? old : null;
      const row = { ...wt, isMain: wt === main && !wt.bare, identity,
        commitTs: commit?.ts, commitSubject: commit?.subject, changes: wt.bare ? [] : keep?.changes ?? null,
        diffTarget: keep?.diffTarget, createdTs, largestChange: keep?.largestChange };
      row.slice = rowSlice(row);
      return row;
    });
    // Pin the original checkout. Stable sort keeps Git order for ties and
    // puts unknown times last without using the date of an unrelated commit.
    rows.sort((a, b) => Number(b.path === main.path) - Number(a.path === main.path) ||
      (b.createdTs ?? 0) - (a.createdTs ?? 0));
    if (!this.state || previous.size !== rows.length || rows.some((row, i) => row !== this.state.worktrees[i])) {
      this.publish({ repo: this.repoPath(), main, base: main.branch || 'HEAD', worktrees: rows });
    } else if (this.listError) this.publish(this.state);
    else this.plugin.updateWorktreeStatus();
    return this.state;
  }

  async loadCommits(repo, worktrees) {
    const heads = new Set();
    for (const wt of worktrees) {
      if (wt.bare || this.commitInfoCache.has(wt.head)) continue;
      invariant(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(wt.head), 'Invalid worktree HEAD.');
      heads.add(wt.head);
    }
    // Bound argument length even on Windows. Shared heads only need one lookup.
    const pending = [...heads];
    for (let i = 0; i < pending.length; i += 256) {
      const batch = pending.slice(i, i + 256);
      const out = await git(repo, ['log', '--no-walk=unsorted', '--no-show-signature', '--format=%H%x00%ct%x00%s', '-z', ...batch, '--']);
      const fields = out.split('\0');
      invariant(fields.pop() === '' && fields.length === 3 * batch.length, 'Incomplete git log output.');
      for (const [index, head] of batch.entries()) {
        const time = fields[3 * index + 1];
        invariant(fields[3 * index] === head && /^\d+$/.test(time), 'Unexpected git log output.');
        this.commitInfoCache.set(head, { ts: Number(time) * 1000, subject: fields[3 * index + 2].trim() });
      }
    }
  }

  // Linked branches compare with their merge-base with main. The main
  // checkout, detached heads and unrelated histories use their own HEAD.
  async diffTarget(row, { repo, main }) {
    if (row.isMain || !row.branch) return 'HEAD';
    const key = `${row.head}:${main.head}`;
    if (row.head === main.head) this.baseShaCache.set(key, row.head);
    if (!this.baseShaCache.has(key)) {
      try {
        this.baseShaCache.set(key, (await git(repo, ['merge-base', main.head || 'HEAD', row.head])).trim());
      } catch (error) {
        if (error.cause?.code !== 1) throw error;
        this.baseShaCache.set(key, null);
      }
    }
    return this.baseShaCache.get(key) || 'HEAD';
  }

  async loadChanges(row, { repo, main }, settings, untrackedSeen) {
    if (row.bare) return row;
    try {
      const status = await git(row.path, ['status', '--porcelain', '-z']);
      const diffTarget = await this.diffTarget(row, { repo, main });
      const diff = parseNameStatus(await git(row.path, ['diff', '--name-status', '-z', diffTarget]));
      const keep = file => settings.showHiddenFiles || !isHiddenPath(file);
      const changes = unionChanges(diff, parseUntracked(status)).filter(change => keep(change.path));
      const largest = needsLineCounts(settings) && changes.length
        ? largestChange(await this.countChangedLines(row.path, diffTarget, changes, untrackedSeen, keep)) : null;
      const updated = { ...row, changes, diffTarget, largestChange: largest };
      updated.slice = rowSlice(updated);
      return updated;
    } catch (error) {
      // Cleanup may race any of the Git queries, not just the first one.
      if (!fs.existsSync(row.path) || (!row.isMain && !fs.existsSync(path.join(row.path, '.git')))) return null;
      throw error;
    }
  }

  publish(state, details = false) {
    const changedRows = new Set();
    const slices = new Map();
    for (const row of state.worktrees) {
      if (this.slices.get(row.path) !== row.slice) changedRows.add(row.path);
      slices.set(row.path, row.slice);
    }
    for (const p of this.slices.keys()) if (!slices.has(p)) changedRows.add(p);
    this.slices = slices;
    this.state = state;
    this.plugin.updateWorktreeStatus();
    const wasStale = this.staleSince;
    if (details) this.detailError = null;
    else this.listError = null;
    if (!this.lastError) this.staleSince = null;
    if (changedRows.size || (wasStale && !this.staleSince)) this.trigger('change', changedRows);
    this.trigger('presence');
  }
}

class WorktreeView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.expandedPaths = new Set();
    this.rowEls = new Map();
  }

  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return 'Worktree Switcher'; }
  getIcon() { return ICON_ID; }

  async onOpen() {
    const store = this.plugin.store;
    this.registerEvent(store.on('change', (changed) => this.renderRows(changed)));
    this.registerEvent(store.on('presence', () => this.patchPresence()));
    this.renderShell();
    store.acquire();
    if (store.state) this.renderRows(null);
  }

  async onClose() {
    this.plugin.store.release();
  }

  renderShell() {
    const el = this.contentEl;
    el.empty();
    el.addClass('worktree-panel');
    this.rowEls.clear();
    this.listKey = null;
    const header = el.createDiv({ cls: 'nav-header worktree-header' });
    this.repoNameEl = header.createSpan({ cls: 'worktree-view-branch' });
    this.liveEl = header.createSpan({ cls: 'worktree-view-fresh' });
    const refreshBtn = header.createEl('button', { cls: 'clickable-icon worktree-icon-button', attr: { 'aria-label': 'Refresh worktrees', title: 'Refresh worktrees' } });
    setIcon(refreshBtn, 'refresh-cw');
    refreshBtn.onclick = () => this.plugin.store.refresh();
    const controls = el.createDiv({ cls: 'worktree-switch-controls' });
    controls.createEl('label', { text: 'Viewing', attr: { for: 'worktree-vault-picker' } });
    this.worktreeSelect = controls.createEl('select', { attr: { id: 'worktree-vault-picker', 'aria-label': 'Switch worktree vault' } });
    this.worktreeSelect.onchange = () => {
      const row = this.plugin.store.state?.worktrees.find((wt) => wt.path === this.worktreeSelect.value);
      if (row) this.plugin.switchWorktree(row).catch((e) => {
        new Notice(e.message);
      }).finally(() => this.renderRows(null));
    };
    this.searchEl = controls.createEl('input', { attr: {
      type: 'search', placeholder: 'Search worktrees…', 'aria-label': 'Search worktrees',
    } });
    this.searchEl.oninput = () => this.filterRows();
    this.searchEl.onkeydown = (event) => {
      if (event.key !== 'Escape' || !this.searchEl.value) return;
      event.preventDefault();
      event.stopPropagation();
      this.searchEl.value = '';
      this.filterRows();
    };
    this.staleEl = el.createDiv({ cls: 'worktree-stale' });
    this.staleEl.hide();
    this.listEl = el.createDiv();
    this.searchStatusEl = el.createDiv({ cls: 'worktree-footer', attr: { role: 'status' } });
    this.searchStatusEl.hidden = true;
    this.footerEl = el.createDiv({ cls: 'worktree-footer' });
  }

  filterRows() {
    const query = this.searchEl.value.trim().toLowerCase();
    let count = 0;
    for (const { row, rowEl } of this.rowEls.values()) {
      rowEl.hidden = !matchesWorktree(row, query, this.plugin.settings);
      if (!rowEl.hidden) count++;
    }
    this.footerEl.hidden = !!query;
    this.searchStatusEl.hidden = !query;
    if (query) this.searchStatusEl.setText(count ? `${count} of ${this.rowEls.size} worktrees` : 'No matching worktrees.');
  }

  renderRows(changedRows) {
    const state = this.plugin.store.state;
    if (!state) return;
    this.repoNameEl.setText(path.basename(state.repo));
    this.repoNameEl.setAttribute('title', path.basename(state.repo));
    // Finishing a scan must not reset a selector that's already open.
    const listKey = JSON.stringify(state.worktrees.map(row => [row.path, branchLabel(row)]));
    const listChanged = this.listKey !== listKey;
    if (listChanged) {
      this.listKey = listKey;
      this.worktreeSelect.empty();
      for (const row of state.worktrees.filter((wt) => !wt.bare)) {
        this.worktreeSelect.createEl('option', { text: row.branch || `Detached ${row.head.slice(0, 8)}`, value: row.path });
      }
    }
    if (listChanged || !changedRows) this.worktreeSelect.value = this.plugin.currentWorktreePath;
    const keep = new Set();
    for (const row of state.worktrees) {
      keep.add(row.path);
      let elInfo = this.rowEls.get(row.path);
      const showChanges = this.expandedPaths.has(row.path) || needsLineCounts(this.plugin.settings);
      if (!elInfo || !changedRows || elInfo.row.identity !== row.identity || (showChanges && changedRows.has(row.path))) {
        const rowEl = elInfo ? elInfo.rowEl : this.listEl.createDiv({ cls: 'worktree-view-item' });
        rowEl.empty();
        elInfo = this.buildRow(rowEl, row, state);
        this.rowEls.set(row.path, elInfo);
      } else {
        elInfo.row = row;
      }
      if (listChanged) this.listEl.appendChild(elInfo.rowEl);
    }
    for (const [p, info] of this.rowEls) {
      if (!keep.has(p)) { info.rowEl.remove(); this.rowEls.delete(p); }
    }
    this.filterRows();
    this.patchPresence();
  }

  buildRow(rowEl, row, state) {
    const info = { rowEl, row };
    const isCurrent = row.path === this.plugin.currentWorktreePath;
    rowEl.toggleClass('worktree-current', isCurrent);
    const head = rowEl.createDiv({ cls: 'worktree-view-row' });
    head.createSpan({ cls: 'worktree-chevron', text: this.expandedPaths.has(row.path) ? '▾' : '▸' });
    const label = branchLabel(row);
    const titleMode = this.plugin.settings.title;
    const title = worktreeTitle(row, titleMode);
    const titleEl = head.createSpan({ cls: 'worktree-view-branch', text: row.locked ? `${title} [locked]` : title });
    titleEl.setAttribute('title', worktreeLineHover(row, titleMode, titleEl.textContent));
    const folderBtn = head.createEl('button', { cls: 'clickable-icon worktree-icon-button', attr: { title: 'Reveal in system file explorer' } });
    setIcon(folderBtn, 'folder-open');
    folderBtn.setAttribute('aria-label', 'Reveal in system file explorer');
    folderBtn.onclick = (ev) => { ev.stopPropagation(); require('electron').shell.openPath(row.path); };
    const mode = this.plugin.settings.subtitle;
    const subtitle = worktreeLine(row, mode);
    if (subtitle != null) {
      const subtitleEl = rowEl.createDiv({ cls: 'worktree-view-meta' });
      subtitleEl.setAttribute('title', worktreeLineHover(row, mode, subtitle));
      if (mode === 'path') {
        // Keep the folder name visible when a long parent path is truncated.
        const directoryName = path.basename(row.path);
        subtitleEl.createSpan({ cls: 'worktree-path-parent', text: row.path.slice(0, row.path.length - directoryName.length) });
        subtitleEl.createSpan({ cls: 'worktree-path-name', text: directoryName });
      } else {
        subtitleEl.createSpan({ cls: 'worktree-path-parent', text: subtitle });
      }
    }
    const actions = rowEl.createDiv({ cls: 'worktree-view-actions' });
    const copyBtn = actions.createEl('button', { cls: 'clickable-icon worktree-icon-button worktree-copy-button' });
    setIcon(copyBtn, 'copy');
    copyBtn.setAttribute('aria-label', `Copy details of ${label} worktree`);
    copyBtn.setAttribute('title', copyBtn.getAttribute('aria-label'));
    copyBtn.onclick = (ev) => {
      ev.stopPropagation();
      // Read the latest row so the menu shows the current commit and changes.
      const fresh = this.plugin.store.state?.worktrees.find((r) => r.path === row.path) || row;
      const menu = new Menu();
      for (const item of worktreeCopyItems(fresh)) {
        menu.addItem((menuItem) => menuItem
          .setTitle(`Copy ${item.label.toLowerCase()}`)
          .setIcon('copy')
          .onClick(async () => {
            let message = `Copied ${item.label.toLowerCase()}: ${item.value}`;
            try { await navigator.clipboard.writeText(item.value); }
            catch (e) { message = `Cannot copy ${item.label.toLowerCase()}: ${e.message}`; }
            // Notices stack over the right sidebar, so repeated copies would
            // cover the copy buttons. Keep only the latest one.
            this.copyNotice?.hide();
            this.copyNotice = new Notice(message);
          }));
      }
      // Anchor to the button so keyboard activation places the menu too.
      const rect = copyBtn.getBoundingClientRect();
      menu.showAtPosition({ x: rect.left, y: rect.bottom });
    };
    if (!row.bare) {
      const switchBtn = actions.createEl('button', { cls: 'clickable-icon worktree-icon-button worktree-switch-button' });
      setIcon(switchBtn, isCurrent ? 'check' : 'arrow-right-left');
      switchBtn.disabled = isCurrent;
      switchBtn.setAttribute('aria-label', isCurrent ? `Current worktree: ${label}` : `Switch to ${label} worktree`);
      switchBtn.setAttribute('title', switchBtn.getAttribute('aria-label'));
      switchBtn.onclick = async (ev) => {
        ev.stopPropagation();
        switchBtn.disabled = true;
        try { await this.plugin.switchWorktree(row); }
        catch (e) { new Notice(e.message); }
        finally { switchBtn.disabled = isCurrent; }
      };
    }
    info.freshEl = actions.createSpan({ cls: 'worktree-view-fresh' });

    const details = rowEl.createDiv();
    if (this.expandedPaths.has(row.path)) this.buildDetails(details, row, state);
    head.onclick = () => {
      if (this.expandedPaths.has(row.path)) this.expandedPaths.delete(row.path);
      else this.expandedPaths.add(row.path);
      const fresh = this.plugin.store.state.worktrees.find((r) => r.path === row.path) || row;
      rowEl.empty();
      this.rowEls.set(row.path, this.buildRow(rowEl, fresh, this.plugin.store.state));
      this.patchPresence();
    };
    return info;
  }

  buildDetails(el, row, state) {
    if (!row.changes) {
      el.createDiv({ cls: 'worktree-view-meta', text: 'Loading changes…' });
      return;
    }
    if (row.changes.length === 0) {
      el.createDiv({ cls: 'worktree-view-meta', text: row.diffTarget === 'HEAD' ? 'No uncommitted changes.' : `No changes vs ${state.base}.` });
    }
    for (const change of row.changes) {
      const fileRow = el.createDiv({ cls: 'worktree-view-file' });
      fileRow.createSpan({ cls: `worktree-view-status worktree-view-status-${change.status}`, text: change.status });
      fileRow.createSpan({ text: change.path });
      fileRow.onclick = async (ev) => {
        ev.stopPropagation();
        const leaf = this.app.workspace.getLeaf(true);
        await leaf.setViewState({
          type: FILE_VIEW_TYPE,
          active: true,
          // Untracked files have no diff — open them in preview.
          state: { wtPath: row.path, file: change.path, diffTarget: row.diffTarget, label: row.branch || row.path, mode: change.status === '?' ? 'preview' : 'diff' },
        });
      };
    }

  }

  patchPresence() {
    const store = this.plugin.store;
    const state = store.state;
    if (!state) {
      if (store.staleSince) {
        this.staleEl.setText(`Cannot read repo: ${store.lastError ? store.lastError.message : 'unknown error'}`);
        this.staleEl.show();
      }
      return;
    }
    if (store.staleSince) {
      this.staleEl.setText(`stale since ${relativeTime(Date.now() - store.staleSince)} ago — ${store.lastError ? store.lastError.message : ''}`);
      this.staleEl.show();
      this.liveEl.setText('○ stale');
    } else {
      this.staleEl.hide();
      this.liveEl.setText('● live');
    }
    let files = 0;
    let loading = false;
    const now = Date.now();
    for (const row of state.worktrees) {
      const info = this.rowEls.get(row.path);
      if (!row.changes) loading = true;
      else if (!row.isMain) files += row.changes.length;
      if (!info) continue;
      const commitAge = row.commitTs == null ? '' : `last commit ${relativeTime(Math.max(0, now - row.commitTs))} ago`;
      if (row.createdTs == null) {
        info.freshEl.setText(commitAge);
      } else {
        const age = now - row.createdTs;
        info.freshEl.setText(age < 1000 ? 'created just now' : `created ${relativeTime(age)} ago`);
      }
      info.freshEl.setAttribute('title', row.createdTs == null ? '' : commitAge);
    }
    const count = Math.max(0, state.worktrees.length - 1);
    this.footerEl.setText(loading ? 'Loading changes…' :
      `${files} file${files === 1 ? '' : 's'} changed across ${count} worktree${count === 1 ? '' : 's'}`);
  }
}

class WorktreeFileView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType() { return FILE_VIEW_TYPE; }
  getDisplayText() { return this.state ? `${path.basename(this.state.file)} @ ${this.state.label}` : 'Worktree file'; }
  getIcon() { return 'git-compare'; }

  async onOpen() {
    const store = this.plugin.store;
    store.acquire(); // file tabs keep the poll alive too
    this.registerEvent(store.on('change', (changed) => {
      if (this.state && (!changed || changed.has(this.state.wtPath))) this.render().catch(error => new Notice(error.message));
    }));
  }

  async onClose() {
    this.plugin.store.release();
  }

  async setState(state, result) {
    this.state = state;
    await this.render();
    return super.setState(state, result);
  }

  getState() { return this.state; }

  async render() {
    const el = this.contentEl;
    el.empty();
    const { wtPath, file, mode } = this.state;
    const storeState = this.plugin.store.state;
    const row = storeState ? storeState.worktrees.find((r) => r.path === wtPath) : null;
    if (storeState && !row) {
      el.createDiv({ cls: 'worktree-view-meta', text: 'This worktree no longer exists (merged or removed).' });
      return;
    }
    const diffTarget = (row && row.diffTarget) || this.state.diffTarget || 'HEAD';

    const header = el.createDiv({ cls: 'worktree-file-header' });
    header.createSpan({ cls: 'worktree-view-branch', text: file });
    const toggle = header.createEl('button', { text: mode === 'diff' ? 'Show preview' : 'Show diff' });
    toggle.onclick = () => {
      this.state.mode = mode === 'diff' ? 'preview' : 'diff';
      this.render();
    };

    const body = el.createDiv();
    if (mode === 'diff') {
      let diff;
      try {
        diff = await git(wtPath, ['diff', diffTarget, '--', file]);
      } catch (e) {
        body.createDiv({ cls: 'worktree-view-error', text: e.message });
        return;
      }
      const pre = body.createEl('pre', { cls: 'worktree-diff' });
      for (const line of diff.split('\n')) {
        const cls =
          line.startsWith('+') ? 'worktree-diff-add' :
          line.startsWith('-') ? 'worktree-diff-del' :
          line.startsWith('@@') ? 'worktree-diff-hunk' : '';
        pre.createDiv({ cls, text: line || ' ' });
      }
    } else {
      const abs = path.join(wtPath, file);
      let content;
      try {
        content = readWorktreeFile(wtPath, file);
      } catch (e) {
        body.createDiv({ cls: 'worktree-view-error', text: `Cannot preview ${file}: ${e.message}` });
        return;
      }
      if (file.endsWith('.md')) {
        const md = body.createDiv({ cls: 'markdown-rendered' });
        await MarkdownRenderer.render(this.app, content, md, abs, this);
      } else {
        body.createEl('pre', { cls: 'worktree-diff', text: content });
      }
    }
  }
}

class WorktreeSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    this.containerEl.empty();
    new Setting(this.containerEl)
      .setName('Repository path')
      .setDesc('Absolute path to the git repository. Leave empty to use the vault folder.')
      .addText((text) =>
        text
          .setPlaceholder('/path/to/repo')
          .setValue(this.plugin.settings.repoPath)
          .onChange(async (value) => {
            this.plugin.settings.repoPath = value.trim();
            this.plugin.store.repositoryPath = null;
            this.plugin.store.baseShaCache.clear();
            this.plugin.store.commitInfoCache.clear();
            await this.plugin.saveData(this.plugin.settings);
            await this.plugin.store.refresh();
          })
      );
    new Setting(this.containerEl)
      .setName('Main branch')
      .setDesc('Branch to open if the current worktree is deleted. Leave empty to prefer main, then master. Requires an existing worktree containing this vault. Press Enter or leave the field to apply.')
      .addText((text) => {
        text.setPlaceholder('Auto: main or master').setValue(this.plugin.settings.mainBranch);
        this.plugin.registerDomEvent(text.inputEl, 'blur', async () => {
          this.plugin.settings.mainBranch = text.getValue().trim();
          this.plugin.autoSwitchAttempt = null;
          await this.plugin.saveData(this.plugin.settings);
          await this.plugin.store.refresh();
        });
        this.plugin.registerDomEvent(text.inputEl, 'keydown', (event) => {
          if (event.key === 'Enter') text.inputEl.blur();
        });
      });
    const lineSetting = (key, name, desc, modes) => new Setting(this.containerEl)
      .setName(name)
      .setDesc(desc)
      .addDropdown((dropdown) => dropdown.addOptions(modes).setValue(this.plugin.settings[key]).onChange(async (value) => {
        this.plugin.settings[key] = value;
        await this.plugin.saveData(this.plugin.settings);
        this.plugin.store.trigger('change', null); // Rebuild open panels now.
        if (value === 'largest') await this.plugin.store.refresh(); // Line counts load only for this option.
      }));
    lineSetting('title', 'Worktree title',
      'Bold line for each worktree in the switcher panel and picker. Falls back to the branch name when the choice is empty.', TITLE_MODES);
    lineSetting('subtitle', 'Worktree subtitle',
      'Grey line under each worktree\'s title. Hover either line to see the folder path.', SUBTITLE_MODES);
    new Setting(this.containerEl)
      .setName('Changes in notes')
      .setDesc('Mark lines added or changed since this worktree\'s branch split from main. In the main checkout, marks show changes since the last commit. Hover a mark to see the earlier text.')
      .addDropdown((dropdown) => dropdown.addOptions(EDITOR_DIFF_MODES).setValue(this.plugin.settings.editorDiff).onChange(async (value) => {
        this.plugin.settings.editorDiff = value;
        await this.plugin.saveData(this.plugin.settings);
        await this.plugin.refreshEditorDiffs();
      }));
    new Setting(this.containerEl)
      .setName('Show hidden files')
      .setDesc('Include dotfiles and hidden folders, including vault settings, in changed-file lists.')
      .addToggle((toggle) => toggle.setValue(this.plugin.settings.showHiddenFiles).onChange(async (value) => {
        this.plugin.settings.showHiddenFiles = value;
        await this.plugin.saveData(this.plugin.settings);
        await this.plugin.store.refresh();
      }));
  }
}

class WorktreePicker extends SuggestModal {
  constructor(app, plugin, rows) {
    super(app);
    this.plugin = plugin;
    this.rows = rows.filter((row) => !row.bare);
    this.setPlaceholder('Switch worktree vault…');
  }

  getSuggestions(query) {
    const q = query.trim().toLowerCase();
    return this.rows.filter(row => matchesWorktree(row, q, this.plugin.settings));
  }

  renderSuggestion(row, el) {
    el.setAttribute('title', row.path);
    el.createDiv({ text: `${worktreeTitle(row, this.plugin.settings.title)}${row.path === this.plugin.currentWorktreePath ? ' · Current' : ''}` });
    const subtitle = worktreeLine(row, this.plugin.settings.subtitle);
    if (subtitle != null) el.createDiv({ cls: 'worktree-view-meta', text: subtitle });
  }

  onChooseSuggestion(row) {
    this.plugin.switchWorktree(row).catch((e) => new Notice(e.message));
  }
}

module.exports = class WorktreeSwitcherPlugin extends Plugin {
  async onload() {
    this.unloaded = false;
    addIcon(ICON_ID, ICON_SVG);
    this.settings = Object.assign({ repoPath: '', mainBranch: '', showHiddenFiles: false,
      title: DEFAULT_TITLE, subtitle: DEFAULT_SUBTITLE, editorDiff: DEFAULT_EDITOR_DIFF }, await this.loadData());
    if (!Object.hasOwn(EDITOR_DIFF_MODES, this.settings.editorDiff)) this.settings.editorDiff = DEFAULT_EDITOR_DIFF;
    if (!Object.hasOwn(TITLE_MODES, this.settings.title)) this.settings.title = DEFAULT_TITLE;
    if (!Object.hasOwn(SUBTITLE_MODES, this.settings.subtitle)) this.settings.subtitle = DEFAULT_SUBTITLE;
    this.switching = false;
    this.tabSnapshot = null;
    this.registerDomEvent(document, 'keydown', (event) => {
      if (this.switching) { event.preventDefault(); event.stopImmediatePropagation(); }
    }, true);
    this.registerDomEvent(document, 'beforeinput', (event) => {
      if (this.switching) { event.preventDefault(); event.stopImmediatePropagation(); }
    }, true);
    this.currentWorktreePath = null;
    try {
      this.currentWorktreePath = fs.realpathSync((await git(this.app.vault.adapter.getBasePath(), ['rev-parse', '--show-toplevel'])).trim());
    } catch (_) { /* The panel reports an unavailable repository until metadata arrives. */ }
    this.store = new WorktreeStore(this);
    for (const event of ['layout-change', 'file-open', 'active-leaf-change']) {
      this.registerEvent(this.app.workspace.on(event, () => this.rememberWorktreeTabs()));
    }
    this.rememberWorktreeTabs();

    this.diffTexts = new Map(); // blob id -> text
    this.diffBlobIds = new Map(); // `${commit}:${path}` -> blob id, or null when absent
    this.diffErrors = new Set(); // base lookup failures already logged
    this.registerEditorExtension(editorDiffExtension());
    this.readingMarks = new ReadingMarks();
    this.registerMarkdownPostProcessor((el, context) => this.readingMarks.process(el, context));
    // Notes already in Reading view were rendered without the processor.
    this.app.workspace.iterateAllLeaves(({ view }) => {
      if (view.getViewType?.() === 'markdown' && view.getMode?.() === 'preview') view.previewMode.rerender(true);
    });
    for (const event of ['file-open', 'layout-change']) {
      this.registerEvent(this.app.workspace.on(event, () => this.scheduleEditorDiffs()));
    }
    this.registerEvent(this.app.vault.on('rename', () => this.scheduleEditorDiffs()));
    // Heads move on commits and switches; both publish a new worktree list.
    this.registerEvent(this.store.on('presence', () => this.scheduleEditorDiffs()));
    this.registerEvent(this.store.on('change', () => this.scheduleEditorDiffs()));

    this.registerView(VIEW_TYPE, (leaf) => new WorktreeView(leaf, this));
    this.registerView(FILE_VIEW_TYPE, (leaf) => new WorktreeFileView(leaf, this));
    this.addSettingTab(new WorktreeSettingTab(this.app, this));

    this.addRibbonIcon(ICON_ID, 'Switch Worktrees', () => this.activateView());
    this.addCommand({
      id: 'open-worktree-view',
      name: 'Switch Worktrees',
      icon: ICON_ID,
      callback: () => this.activateView(),
    });
    this.addCommand({
      id: 'switch-worktree-vault',
      name: 'Switch worktree in this window',
      callback: () => this.showWorktreePicker().catch((e) => new Notice(e.message)),
    });
    this.statusEl = this.addStatusBarItem();
    this.statusEl.addClass('mod-clickable', 'worktree-status-switcher');
    this.statusEl.setAttribute('role', 'button');
    this.statusEl.setAttribute('tabindex', '0');
    this.statusEl.setAttribute('aria-label', 'Switch worktree vault');
    this.registerDomEvent(this.statusEl, 'click', () => this.showWorktreePicker().catch((e) => new Notice(e.message)));
    this.registerDomEvent(this.statusEl, 'keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        this.showWorktreePicker().catch((e) => new Notice(e.message));
      }
    });
    this.updateWorktreeStatus();
    if (!this.unloaded) {
      this.store.acquire();
      await this.store.refresh({ details: false });
    }
  }

  onunload() {
    this.unloaded = true;
    this.store.stop();
    if (this.editorDiffTimer) window.clearTimeout(this.editorDiffTimer);
    this.readingMarks?.destroy();
  }

  scheduleEditorDiffs() {
    if (this.unloaded || !this.diffTexts) return; // Not loaded yet.
    this.editorDiffGeneration = (this.editorDiffGeneration || 0) + 1; // Drop refreshes in flight.
    window.clearTimeout(this.editorDiffTimer);
    this.editorDiffTimer = window.setTimeout(() => {
      this.refreshEditorDiffs().catch((error) => console.error('Worktree Switcher: editor highlights', error));
    }, 50);
  }

  // Sends each open note's editor and Reading view the text it had at the diff base.
  async refreshEditorDiffs() {
    if (this.switching) return; // The switch schedules a refresh when it ends.
    const generation = this.editorDiffGeneration = (this.editorDiffGeneration || 0) + 1;
    const editors = [];
    this.app.workspace.iterateAllLeaves((leaf) => {
      const view = leaf.view;
      if (view.getViewType?.() === 'markdown' && view.file && view.editor?.cm) editors.push(view);
    });
    const reading = new Map(); // docId -> { file, base, el }
    for (const view of editors) {
      // The view can show another note, or another worktree, once Git answers.
      const file = view.file?.path;
      const cm = view.editor?.cm;
      if (!file || !cm) continue; // Closed while an earlier note was read.
      let base = null;
      if (this.settings.editorDiff !== 'off') {
        try {
          base = await this.editorDiffBase(file, cm.state.field(diffField, false)?.base);
        } catch (error) {
          // Polls retry a missing base; report each distinct failure once.
          const seen = `${file}\0${error.message}`;
          if (!this.diffErrors.has(seen)) {
            if (this.diffErrors.size > 256) this.diffErrors.clear();
            this.diffErrors.add(seen);
            console.error('Worktree Switcher: cannot read the base of', file, error);
          }
        }
      }
      if (generation !== this.editorDiffGeneration || this.unloaded || this.switching) return;
      if (view.file?.path !== file || view.editor?.cm !== cm) continue;
      if (view.previewMode?.docId) reading.set(view.previewMode.docId, { file, base, el: view.previewMode.containerEl });
      const current = cm.state.field(diffField, false);
      if (current === undefined) continue;
      if ((current.base?.key ?? null) !== (base?.key ?? null)) cm.dispatch({ effects: setDiffBase.of(base) });
    }
    this.readingMarks.setBases(reading);
  }

  // `previous` is the editor's current base, reused when nothing changed so
  // many open notes don't overflow the text cache on every refresh.
  async editorDiffBase(file, previous = null) {
    const state = this.store.state;
    const row = state?.worktrees.find((r) => r.path === this.currentWorktreePath);
    if (!row || row.bare) return null;
    const target = await this.store.diffTarget(row, state);
    const commit = target === 'HEAD' ? row.head : target;
    invariant(/^[a-f0-9]{40,64}$/.test(commit || ''), 'The diff base is not a commit.');
    // The worktree path is resolved, so resolve a vault opened through a symlink too.
    const vault = fs.realpathSync(this.app.vault.adapter.getBasePath());
    const relative = path.relative(this.currentWorktreePath, path.join(vault, file)).split(path.sep).join('/');
    invariant(relative && !relative.startsWith('../'), 'The note is outside the worktree.');
    const label = target === 'HEAD' ? 'the last commit' : (state.main.branch || 'main');
    // A commit's tree never changes, so each lookup runs once. An empty
    // listing means the note is not in the base and every line is new; a tree
    // a partial clone lacks fails the lookup, which is not cached.
    const spec = `${commit}:${relative}`;
    if (!this.diffBlobIds.has(spec)) {
      const entry = await git(row.path, ['ls-tree', '-z', commit, '--', relative], { offline: true });
      const match = /^\d+ blob ([a-f0-9]+)\t/.exec(entry);
      if (this.diffBlobIds.size > 512) this.diffBlobIds.clear();
      this.diffBlobIds.set(spec, match ? match[1] : null);
    }
    const blob = this.diffBlobIds.get(spec);
    const mode = this.settings.editorDiff;
    const key = `${blob || 'new'}:${label}:${mode}`;
    if (previous?.key === key) return previous;
    let text = '';
    if (blob) {
      if (!this.diffTexts.has(blob)) {
        if (this.diffTexts.size > 64) this.diffTexts.clear();
        // Obsidian drops a byte order mark when it reads a note; Git keeps it.
        const text = await git(row.path, ['cat-file', 'blob', blob], { offline: true });
        this.diffTexts.set(blob, text.replace(/^\uFEFF/, ''));
      }
      text = this.diffTexts.get(blob);
    }
    return { key, text, label, mode };
  }

  updateWorktreeStatus() {
    if (!this.statusEl) return;
    const current = this.store.state?.worktrees.find((row) => row.path === this.currentWorktreePath);
    const missing = !fs.existsSync(this.app.vault.adapter.getBasePath());
    this.statusEl.setText(missing ? 'Worktree deleted · choose another ▾' :
      current ? `Worktree: ${current.branch || 'Detached HEAD'} ▾` : 'Switch worktree ▾');
    this.statusEl.setAttribute('title', `Switch this window’s notes and file tree to another worktree.\n${this.app.vault.adapter.getBasePath()}`);
  }

  async showWorktreePicker() {
    const details = needsLineCounts(this.settings);
    await this.store.refresh({ details });
    const error = details ? this.store.lastError : this.store.listError;
    invariant(this.store.state && !error, error?.message || 'Cannot read the repository.');
    new WorktreePicker(this.app, this, this.store.state.worktrees).open();
  }

  captureWorktreeTabs() {
    const tabs = [];
    this.app.workspace.iterateAllLeaves((leaf) => {
      if (leaf.view.file) tabs.push({ leaf, state: leaf.getViewState(), file: leaf.view.file.path,
        active: leaf === this.app.workspace.activeLeaf });
    });
    return tabs;
  }

  rememberWorktreeTabs() {
    if (this.unloaded || this.switching || !this.currentWorktreePath) return;
    const vault = this.app.vault.adapter.getBasePath();
    const missingSource = !fs.existsSync(vault) || !fs.existsSync(path.join(this.currentWorktreePath, '.git'));
    // Keep the layout during deletion. After a failed automatic attempt, honor
    // subsequent tab changes while the user chooses another destination.
    if (missingSource && !this.autoSwitchError) return;
    const tabs = this.captureWorktreeTabs();
    const previous = this.tabSnapshot?.vault === vault ? this.tabSnapshot.tabs : [];
    // Cleanup can remove notes before .git. Retain tabs lost with those files,
    // while dropping tabs the user closed with their files still on disk.
    const vanished = this.autoSwitchError ?
      (this.tabSnapshot?.vault === vault ? this.tabsClosedBeforeFailure || [] : []) : previous.filter(old =>
      !tabs.some(tab => tab.leaf === old.leaf) && !fs.existsSync(path.join(vault, old.file)));
    this.tabSnapshot = { vault, tabs: [...vanished, ...tabs] };
  }

  async autoSwitchDeletedWorktree() {
    if (this.unloaded || this.switching || !this.currentWorktreePath) return;
    const sourceVault = this.app.vault.adapter.getBasePath();
    if (fs.existsSync(sourceVault) && fs.existsSync(path.join(this.currentWorktreePath, '.git'))) {
      this.autoSwitchError = null;
      this.tabsClosedBeforeFailure = null;
      this.autoSwitchAttempt = null;
      return;
    }
    try {
      const branches = this.settings.mainBranch?.trim() ? [this.settings.mainBranch.trim()] : ['main', 'master'];
      let target;
      for (const branch of branches) {
        target = this.store.state.worktrees.find(row => row.branch === branch && !row.bare &&
          row.path !== this.currentWorktreePath && fs.existsSync(row.path));
        if (target) break;
      }
      invariant(target, `The current worktree was deleted. No surviving worktree for ${branches.join(' or ')}. Choose another worktree or change Main branch in settings.`);
      const attempt = JSON.stringify([sourceVault, this.currentWorktreePath, this.settings.mainBranch,
        target.path, target.head]);
      if (this.autoSwitchAttempt === attempt) return;
      this.autoSwitchAttempt = attempt;
      // Reject a missing or escaped vault before locking input or touching tabs.
      resolveWorktreeVault(sourceVault, this.currentWorktreePath, target.path, { allowMissingSource: true });
      await this.switchWorktree(target);
      this.autoSwitchError = null;
      this.tabsClosedBeforeFailure = null;
    } catch (error) {
      if (!this.autoSwitchError && this.tabSnapshot?.vault === sourceVault) {
        const openTabs = this.captureWorktreeTabs();
        // Keep tabs already lost to deletion, while later user closures can be
        // honored separately during destination selection after this failure.
        this.tabsClosedBeforeFailure = this.tabSnapshot.tabs.filter(old =>
          !openTabs.some(tab => tab.leaf === old.leaf));
      }
      // A failed target is retried only when it changes or the setting is applied.
      // Manual switching remains available without repeating edits every poll.
      if (this.autoSwitchError !== error.message) new Notice(`Automatic worktree switch failed: ${error.message} Choose another worktree or apply Main branch in settings to retry.`, 15000);
      this.autoSwitchError = error.message;
    }
  }

  async switchWorktree(row) {
    invariant(!this.switching, 'A worktree switch is already in progress.');
    this.switching = true;
    this.editorDiffGeneration = (this.editorDiffGeneration || 0) + 1; // Drop refreshes in flight.
    document.body.addClass('worktree-is-switching');
    const progress = new Notice('Switching worktree in this window…', 0);
    const retainedEditors = new Map();
    let sourceDeleted = false;
    let sourceVault;
    try {
      sourceVault = this.app.vault.adapter.getBasePath();
      // Never spawn Git in a folder that external cleanup may have removed.
      const sourceWorktree = this.currentWorktreePath ||
        fs.realpathSync((await git(sourceVault, ['rev-parse', '--show-toplevel'])).trim());
      const startingTabs = this.captureWorktreeTabs();
      const savedTabs = this.tabSnapshot?.vault === sourceVault ? this.tabSnapshot.tabs : [];
      const snapshot = [...new Map([...savedTabs, ...startingTabs].map(tab => [tab.leaf, tab])).values()];
      await this.store.refresh({ details: false });
      invariant(this.store.state && !this.store.listError, 'Refresh the worktree list before switching.');
      const target = this.store.state.worktrees.find((wt) => wt.path === row.path && !wt.bare);
      invariant(target, 'This worktree no longer exists.');
      invariant(fs.existsSync(target.path), 'The selected worktree was deleted. Choose another worktree.');
      if (fs.realpathSync(target.path) === sourceWorktree) return;
      const repository = fs.realpathSync(this.store.repoPath());
      const [sourceCommon, targetCommon] = await Promise.all([
        git(repository, ['rev-parse', '--git-common-dir']),
        git(target.path, ['rev-parse', '--git-common-dir']),
      ]);
      invariant(fs.realpathSync(path.resolve(repository, sourceCommon.trim())) ===
        fs.realpathSync(path.resolve(target.path, targetCommon.trim())), 'The target belongs to a different repository.');
      assertSwitchableAdapter(this.app.vault.adapter, this.app.metadataCache);
      const targetVault = resolveWorktreeVault(sourceVault, sourceWorktree, target.path, { allowMissingSource: true });
      const targetEntries = await scanWorktreeVault(targetVault);
      const tabs = this.captureWorktreeTabs();
      sourceDeleted = !fs.existsSync(sourceVault) || !fs.existsSync(path.join(sourceWorktree, '.git'));
      // Carry the current layout across every switch. A deleted source can have
      // lost its tabs before this command starts, so include its last snapshot.
      const restoreTabs = sourceDeleted ? [...new Map([...snapshot, ...tabs].map(tab => [tab.leaf, tab])).values()] : tabs;
      const activeLeaf = (sourceDeleted && snapshot.find(tab => tab.active)?.leaf) || this.app.workspace.activeLeaf;
      const sourceBackupData = new Map();
      if (sourceDeleted && tabs.length) {
        // Save open editor buffers outside the vanished worktree before clearing
        // any tabs. Never resurrect deleted notes through delayed autosaves.
        for (const tab of tabs) {
          if (typeof tab.leaf.view.editor?.getValue === 'function') sourceBackupData.set(tab.leaf, tab.leaf.view.editor.getValue());
        }
        const recoveryFile = await preserveDeletedWorktreeBuffers(this.app.vault, tabs, sourceVault);
        new Notice(`Saved open notes from the deleted worktree to ${recoveryFile}`, 15000);
      } else {
        for (const { leaf } of tabs) {
          if (typeof leaf.view.save === 'function') await leaf.view.save();
          else invariant(leaf.view.getViewType() !== 'markdown', 'Save your open notes before switching.');
        }
      }
      // Obsidian's Markdown TextFileView checks saving before any write, including
      // its debounce's bound save callback. Pause that path while keeping its
      // editor mounted; onModify also skips a view while saving is true.
      await this.app.vault.adapter.queue(async () => {});
      for (const tab of tabs) {
        const view = tab.leaf.view;
        if (targetEntries.get(tab.file)?.type !== 'file' || view.getViewType?.() !== 'markdown' ||
            typeof view.setData !== 'function' || typeof view.getViewData !== 'function' ||
            typeof view.saving !== 'boolean' || typeof view.saveAgain !== 'boolean' ||
            typeof view.dirty !== 'boolean' || !('lastSavedData' in view)) continue;
        invariant(!view.saving, 'A note is still being saved. Try switching again when the save finishes.');
        const pausedData = view.getViewData();
        // An edit can arrive after save() resolved. The unload path saves it to
        // the source before redirecting, rather than overwriting it in place.
        if (!sourceDeleted && pausedData !== view.lastSavedData) continue;
        retainedEditors.set(tab.leaf, { view, tab, lastSavedData: view.lastSavedData,
          dirty: view.dirty, saveAgain: view.saveAgain, refreshed: false,
          pausedData: sourceBackupData.get(tab.leaf) ?? pausedData, ephemeral: view.getEphemeralState?.() });
      }
      for (const { view } of retainedEditors.values()) {
        view.saving = true;
        view.saveAgain = false;
        view.dirty = false;
        view.lastSavedData = null;
      }
      // Other file views keep the existing unload path to stop delayed saves.
      const cleared = [];
      try {
        for (const tab of tabs) {
          if (retainedEditors.has(tab.leaf)) continue;
          await tab.leaf.setViewState({ type: 'empty' });
          cleared.push(tab);
        }
        await rebaseWorktreeVault(this.app.vault, this.app.metadataCache, targetVault);
      } catch (error) {
        if (this.app.vault.adapter.getBasePath() === sourceVault) {
          for (const tab of cleared) await tab.leaf.setViewState(tab.state);
        }
        throw error;
      }
      this.currentWorktreePath = fs.realpathSync(target.path);
      for (const [leaf, held] of retainedEditors) {
        const { view, tab, ephemeral } = held;
        if (leaf.view !== view) continue;
        const latestData = view.getViewData();
        if (latestData !== held.pausedData) {
          held.backupPending = true;
          const backup = await preserveWorktreeText(this.app.vault, [{ file: tab.file, content: latestData }], sourceVault);
          held.backupPending = false;
          new Notice(`Saved changes received during the switch to ${backup}`, 15000);
          await leaf.setViewState({ type: 'empty' });
          continue;
        }
        try {
          invariant(view.file === this.app.vault.getFileByPath(tab.file), 'The open note changed during the worktree switch.');
          const content = readWorktreeFile(targetVault, tab.file);
          view.lastSavedData = content;
          // A new document resets undo history while retaining the view and
          // editor objects; undo must never bring the source branch's text back.
          view.setData(content, true);
          if (ephemeral && view.setEphemeralState) view.setEphemeralState(ephemeral);
          invariant(view.getViewData() === content, 'The editor did not load the destination note completely.');
          view.dirty = false;
          view.saveAgain = false;
          held.refreshed = true;
        } catch (_) {
          // An incompatible editor can still use the regular reopen path.
          view.lastSavedData = null;
          await leaf.setViewState({ type: 'empty' });
        }
      }
      this.updateWorktreeStatus();
      this.store.trigger('change', null);
      const availableLeaves = new Set();
      this.app.workspace.iterateAllLeaves((leaf) => availableLeaves.add(leaf));
      let nextActiveLeaf = null;
      for (const tab of restoreTabs) {
        if (!this.app.vault.getFileByPath(tab.file)) {
          if (availableLeaves.has(tab.leaf) &&
              (tabs.some(current => current.leaf === tab.leaf) || tab.leaf.view.getViewType() === 'empty')) {
            tab.leaf.detach();
            availableLeaves.delete(tab.leaf);
          }
          continue;
        }
        let leaf = tab.leaf;
        const repurposed = availableLeaves.has(leaf) && !tabs.some(current => current.leaf === leaf) &&
          leaf.view.getViewType() !== 'empty';
        if (!availableLeaves.has(leaf) || repurposed) {
          // Obsidian may have detached the source tab on external deletion.
          // A leaf reused for a graph or another view must also stay intact.
          if (!sourceDeleted) continue;
          leaf = this.app.workspace.getLeaf('tab');
          availableLeaves.add(leaf);
        }
        if (!retainedEditors.get(leaf)?.refreshed) await leaf.setViewState(tab.state);
        if (tab.leaf === activeLeaf && !repurposed) nextActiveLeaf = leaf;
      }
      if (nextActiveLeaf || availableLeaves.has(activeLeaf)) {
        this.app.workspace.setActiveLeaf(nextActiveLeaf || activeLeaf, { focus: true });
      }
      this.app.workspace.trigger('file-open', this.app.workspace.getActiveFile());
      new Notice(`Viewing ${target.branch || 'detached worktree'} in this window`);
      this.autoSwitchError = null;
      this.tabsClosedBeforeFailure = null;
    } finally {
      const cleanupErrors = [];
      for (const { view, tab, lastSavedData, dirty, saveAgain, refreshed, backupPending, pausedData } of retainedEditors.values()) {
        if (!refreshed) {
          if (this.app.vault.adapter.getBasePath() !== sourceVault && tab.leaf.view === view) {
            if (backupPending) {
              cleanupErrors.push(new Error(`Unsaved text in ${tab.file} could not be backed up.`));
              continue;
            }
            try {
              // An earlier editor may have failed before this one was reached.
              // Preserve any late changes before closing its paused view too.
              const content = view.getViewData();
              if (content !== pausedData) {
                const backup = await preserveWorktreeText(this.app.vault, [{ file: tab.file, content }], sourceVault);
                new Notice(`Saved changes received during the switch to ${backup}`, 15000);
              }
              await tab.leaf.setViewState({ type: 'empty' });
            }
            catch (error) {
              view.lastSavedData = null;
              cleanupErrors.push(error);
              continue;
            }
          }
          view.lastSavedData = !sourceDeleted && this.app.vault.adapter.getBasePath() === sourceVault ? lastSavedData : null;
          view.dirty = dirty;
          view.saveAgain = saveAgain;
        }
        view.saving = false;
        if (tab.leaf.view === view && view.lastSavedData !== null && view.getViewData() !== view.lastSavedData) {
          view.requestSave?.();
        }
      }
      progress.hide();
      document.body.removeClass('worktree-is-switching');
      this.switching = false;
      this.rememberWorktreeTabs();
      this.scheduleEditorDiffs();
      if (cleanupErrors.length) {
        const error = new Error('Some notes could not be backed up or closed safely after the switch failed. Their autosaves remain paused. Copy any unsaved text before restarting Obsidian.', { cause: cleanupErrors[0] });
        new Notice(error.message, 0);
        throw error;
      }
    }
  }

  async activateView() {
    const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE);
    const leaf = existing[0] || this.app.workspace.getRightLeaf(false);
    await leaf.setViewState({ type: VIEW_TYPE, active: true });
    this.app.workspace.revealLeaf(leaf);
  }
};
