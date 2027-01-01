'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { resolveWorktreeVault, isHiddenPath, scanWorktreeVault, rebaseWorktreeVault, preserveDeletedWorktreeBuffers, worktreeLine, worktreeTitle, worktreeCopyItems, parseNumstat, largestChange } = require('./main.js');

function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'obsidian-worktree-switch-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sourceWorktree = path.join(dir, 'main');
  const targetWorktree = path.join(dir, 'feature');
  const sourceVault = path.join(sourceWorktree, 'Notes');
  const targetVault = path.join(targetWorktree, 'Notes');
  const sourceConfig = path.join(sourceVault, '.obsidian');
  const targetConfig = path.join(targetVault, '.obsidian');
  fs.mkdirSync(sourceConfig, { recursive: true });
  fs.mkdirSync(targetVault, { recursive: true });
  fs.writeFileSync(path.join(sourceVault, 'note.md'), 'Unsaved-on-Git source note');
  fs.writeFileSync(path.join(targetVault, 'note.md'), 'Different target branch note');
  return { dir, sourceWorktree, targetWorktree, sourceVault, targetVault, sourceConfig, targetConfig };
}

test('maps a subfolder vault into the selected worktree, including spaces', (t) => {
  const f = fixture(t);
  assert.equal(resolveWorktreeVault(f.sourceVault, f.sourceWorktree, f.targetWorktree), f.targetVault);
  const renamed = path.join(f.dir, 'feature with spaces');
  fs.renameSync(f.targetWorktree, renamed);
  assert.equal(resolveWorktreeVault(f.sourceVault, f.sourceWorktree, renamed), path.join(renamed, 'Notes'));
  assert.equal(resolveWorktreeVault(f.sourceWorktree, f.sourceWorktree, renamed), renamed);
});

test('rejects missing vaults, unrelated source folders, and escaped target symlinks', (t) => {
  const f = fixture(t);
  assert.throws(() => resolveWorktreeVault(f.sourceVault, f.targetWorktree, f.sourceWorktree), /outside/);
  fs.rmSync(f.targetVault, { recursive: true });
  assert.throws(() => resolveWorktreeVault(f.sourceVault, f.sourceWorktree, f.targetWorktree), /does not contain a vault/);
  fs.symlinkSync(f.sourceVault, f.targetVault, 'dir');
  assert.throws(() => resolveWorktreeVault(f.sourceVault, f.sourceWorktree, f.targetWorktree), /outside its worktree/);
});

test('in-place switching preserves branch refs and dirty notes in real Git worktrees', async (t) => {
  const f = await liveFixture(t);
  fs.rmSync(f.targetWorktree, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', f.sourceWorktree, ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
  git('init', '-b', 'master');
  git('add', 'Notes/note.md');
  git('-c', 'user.name=Switcher Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fixture');
  git('worktree', 'add', '-b', 'notes/test', f.targetWorktree);
  fs.writeFileSync(path.join(f.sourceVault, 'note.md'), 'Dirty main note');
  fs.writeFileSync(path.join(f.targetVault, 'note.md'), 'Dirty feature note');
  const refs = git('show-ref');
  await rebaseWorktreeVault(f.vault, f.cache, f.targetVault);
  assert.equal(git('show-ref'), refs);
  assert.equal(git('branch', '--show-current').trim(), 'master');
  assert.equal(execFileSync('git', ['-C', f.targetWorktree, 'branch', '--show-current'], { encoding: 'utf8' }).trim(), 'notes/test');
  assert.equal(fs.readFileSync(path.join(f.sourceVault, 'note.md'), 'utf8'), 'Dirty main note');
  assert.equal(fs.readFileSync(path.join(f.targetVault, 'note.md'), 'utf8'), 'Dirty feature note');
});

test('hidden-file filtering supports custom settings and leaves notes visible', () => {
  assert.equal(isHiddenPath('Notes/.obsidian/plugins/example/main.js'), true);
  assert.equal(isHiddenPath('Notes/.custom-config/workspace.json'), true);
  assert.equal(isHiddenPath('.gitignore'), true);
  assert.equal(isHiddenPath('Notes/hello.md'), false);
  assert.equal(isHiddenPath('Notes/attachments/hello.png'), false);
  assert.equal(isHiddenPath('Notes/obsidian-guide.md'), false);
});

// Use real directories and real reads/writes. The small adapter below implements
// the desktop adapter's event/queue contract; native UI verification covers the
// actual installed Obsidian implementation as well.
async function liveFixture(t) {
  const f = fixture(t);
  const events = [];
  const tree = new Map();
  const metadata = new Map();
  const cache = { workQueue: { queue: (fn) => Promise.resolve().then(fn) },
    saveFileCache: (name, value) => metadata.set(name, value) };
  const adapter = {
    basePath: f.sourceVault, files: { '/': { type: 'folder', realpath: '/' } }, promise: Promise.resolve(),
    getBasePath() { return this.basePath; },
    getFullRealPath(name) { return path.join(this.basePath, name); },
    queue(fn) { const next = this.promise.then(fn, fn); this.promise = next; return next; },
    stopWatch() { this.handler = null; this.watching = false; },
    async startWatchPath() { this.watching = true; },
    async watchHiddenRecursive() {},
    async reconcileDeletion(raw, name) {
      for (const key of Object.keys(this.files)) {
        if (key === name || key.startsWith(name + '/')) {
          delete this.files[key]; this.handler?.('delete', key);
        }
      }
    },
    async reconcileFile(raw, name) {
      if (this.failOnce) { this.failOnce = false; throw new Error('simulated scan failure'); }
      const stat = fs.statSync(this.getFullRealPath(raw));
      const old = this.files[name];
      const entry = { realpath: raw, type: stat.isDirectory() ? 'folder' : 'file', mtime: Math.round(stat.mtimeMs), size: stat.size };
      this.files[name] = entry;
      if (!old) this.handler?.('create', name, entry);
      else if (entry.type === 'file' && old.mtime !== entry.mtime) this.handler?.('modify', name, entry);
    },
  };
  adapter.handler = (event, name, entry) => {
    events.push([event, name]);
    if (event === 'delete') tree.delete(name);
    else if (tree.has(name)) Object.assign(tree.get(name), { path: name, type: entry.type });
    else tree.set(name, { path: name, type: entry.type });
  };
  for (const [name, entry] of await scanWorktreeVault(f.sourceVault)) await adapter.reconcileFile(entry.raw, name);
  const vault = { adapter, configDir: '.obsidian', getFiles: () => [...tree.values()].filter((x) => x.type === 'file'),
    getFileByPath: name => tree.get(name)?.type === 'file' ? tree.get(name) : null };
  return { ...f, adapter, vault, cache, metadata, events, tree };
}

test('in-place switch redirects reads and edits, reconciles file trees, and keeps settings at home', async (t) => {
  const f = await liveFixture(t);
  fs.writeFileSync(path.join(f.sourceVault, 'source-only.md'), 'main only');
  fs.writeFileSync(path.join(f.targetVault, 'target-only.md'), 'feature only');
  fs.mkdirSync(path.join(f.targetVault, '.obsidian'), { recursive: true });
  fs.writeFileSync(path.join(f.targetConfig, 'app.json'), '{"target":"untouched"}');
  await f.adapter.reconcileFile('source-only.md', 'source-only.md');
  await rebaseWorktreeVault(f.vault, f.cache, f.targetVault);
  assert.equal(f.vault.adapter, f.adapter, 'native vault/adapter identity stays the same');
  assert.deepEqual(f.vault.getFiles().map((x) => x.path).sort(), ['note.md', 'target-only.md']);
  assert.equal(fs.readFileSync(f.adapter.getFullRealPath('note.md'), 'utf8'), 'Different target branch note');
  fs.writeFileSync(f.adapter.getFullRealPath('note.md'), 'edited feature');
  assert.equal(fs.readFileSync(path.join(f.sourceVault, 'note.md'), 'utf8'), 'Unsaved-on-Git source note');
  fs.writeFileSync(f.adapter.getFullRealPath('.obsidian/app.json'), '{"home":true}');
  assert.equal(fs.readFileSync(path.join(f.targetConfig, 'app.json'), 'utf8'), '{"target":"untouched"}');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.sourceConfig, 'app.json'))), { home: true });
  await rebaseWorktreeVault(f.vault, f.cache, f.sourceVault);
  assert.deepEqual(f.vault.getFiles().map((x) => x.path).sort(), ['note.md', 'source-only.md']);
  assert.equal(fs.readFileSync(path.join(f.targetVault, 'note.md'), 'utf8'), 'edited feature');
  assert.equal(f.adapter.watching, true);
});

test('same-mtime same-size branch notes invalidate metadata and emit modify', async (t) => {
  const f = await liveFixture(t);
  fs.writeFileSync(path.join(f.sourceVault, 'note.md'), 'main');
  fs.writeFileSync(path.join(f.targetVault, 'note.md'), 'feature');
  for (const root of [f.sourceVault, f.targetVault]) fs.utimesSync(path.join(root, 'note.md'), 100, 100);
  await f.adapter.reconcileFile('note.md', 'note.md');
  f.metadata.set('note.md', { hash: 'old-main-content' });
  f.events.length = 0;
  await rebaseWorktreeVault(f.vault, f.cache, f.targetVault);
  assert.equal(f.metadata.get('note.md'), null);
  assert.ok(f.events.some(([event, name]) => event === 'modify' && name === 'note.md'));
});

test('failed in-place switch rolls back its root, tree, and watchers without touching note contents', async (t) => {
  const f = await liveFixture(t);
  f.adapter.failOnce = true;
  await assert.rejects(rebaseWorktreeVault(f.vault, f.cache, f.targetVault), /restored the previous vault/);
  assert.equal(f.adapter.getBasePath(), f.sourceVault);
  assert.deepEqual(f.vault.getFiles().map((x) => x.path), ['note.md']);
  assert.equal(f.adapter.watching, true);
  assert.equal(fs.readFileSync(path.join(f.targetVault, 'note.md'), 'utf8'), 'Different target branch note');
});

test('unsupported adapters and escaped symlinks fail before changing the active root', async (t) => {
  const f = await liveFixture(t);
  const reconcile = f.adapter.reconcileFile;
  f.adapter.reconcileFile = undefined;
  await assert.rejects(rebaseWorktreeVault(f.vault, f.cache, f.targetVault), /missing adapter.reconcileFile/);
  f.adapter.reconcileFile = reconcile;
  fs.symlinkSync(path.join(f.sourceVault, 'note.md'), path.join(f.targetVault, 'outside.md'));
  await assert.rejects(rebaseWorktreeVault(f.vault, f.cache, f.targetVault), /escapes its worktree/);
  assert.equal(f.adapter.getBasePath(), f.sourceVault);
  assert.equal(typeof f.adapter.handler, 'function');
});

test('scanner rejects filename collisions and recursive symlinks without reading hidden configuration', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.targetVault, 'a b.md'), 'a');
  fs.writeFileSync(path.join(f.targetVault, 'a\u00a0b.md'), 'b');
  await assert.rejects(scanWorktreeVault(f.targetVault), /normalize to the same name/);
  fs.unlinkSync(path.join(f.targetVault, 'a\u00a0b.md'));
  fs.symlinkSync(f.targetVault, path.join(f.targetVault, 'loop'));
  await assert.rejects(scanWorktreeVault(f.targetVault), /forms a loop/);
});

test('a deleted source worktree still maps to an existing target vault', (t) => {
  const f = fixture(t);
  fs.rmSync(f.sourceWorktree, { recursive: true });
  assert.throws(() => resolveWorktreeVault(f.sourceVault, f.sourceWorktree, f.targetWorktree), /ENOENT/);
  assert.equal(resolveWorktreeVault(f.sourceVault, f.sourceWorktree, f.targetWorktree,
    { allowMissingSource: true }), f.targetVault);
  assert.throws(() => resolveWorktreeVault(path.join(f.dir, 'outside'), f.sourceWorktree,
    f.targetWorktree, { allowMissingSource: true }), /outside/);
  assert.equal(fs.existsSync(f.sourceWorktree), false);
});

test('recovering from a deleted current vault reconciles the tree without recreating it', async (t) => {
  const f = await liveFixture(t);
  // The settings root was pinned on the first switch, before the worktree disappeared.
  f.adapter[Symbol.for('worktree-switcher.root-routing')] = { home: f.targetVault, configDir: '.obsidian' };
  fs.rmSync(f.sourceWorktree, { recursive: true });
  await rebaseWorktreeVault(f.vault, f.cache, f.targetVault);
  assert.equal(f.adapter.getBasePath(), f.targetVault);
  assert.deepEqual(f.vault.getFiles().map(x => x.path), ['note.md']);
  assert.equal(fs.readFileSync(f.adapter.getFullRealPath('note.md'), 'utf8'), 'Different target branch note');
  assert.equal(fs.existsSync(f.sourceWorktree), false);
  assert.equal(f.adapter.watching, true);
});

test('a deleted destination fails before redirecting reads or changing the source tree', async (t) => {
  const f = await liveFixture(t);
  fs.rmSync(f.targetWorktree, { recursive: true });
  await assert.rejects(rebaseWorktreeVault(f.vault, f.cache, f.targetVault), /ENOENT/);
  assert.equal(f.adapter.getBasePath(), f.sourceVault);
  assert.deepEqual(f.vault.getFiles().map(x => x.path), ['note.md']);
  assert.equal(fs.readFileSync(f.adapter.getFullRealPath('note.md'), 'utf8'), 'Unsaved-on-Git source note');
});

test('deleted source editor buffers are preserved at the surviving settings root', async (t) => {
  const f = await liveFixture(t);
  f.adapter[Symbol.for('worktree-switcher.root-routing')] = { home: f.targetVault, configDir: '.obsidian' };
  fs.rmSync(f.sourceWorktree, { recursive: true });
  const file = await preserveDeletedWorktreeBuffers(f.vault, [
    { file: 'note.md', leaf: { view: { editor: { getValue: () => 'Unsaved recovered text' } } } },
  ], f.sourceVault);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
    sourceVault: f.sourceVault, recovered: [{ file: 'note.md', content: 'Unsaved recovered text' }],
  });
  assert.equal(fs.existsSync(f.sourceWorktree), false);
  await assert.rejects(preserveDeletedWorktreeBuffers(f.vault,
    [{ file: 'drawing.canvas', leaf: { view: {} } }], f.sourceVault), /Save open non-text files/);
});

function pluginModule(overrides = {}) {
  const vm = require('node:vm');
  const shim = Object.fromEntries(['Plugin', 'ItemView', 'PluginSettingTab', 'Setting',
    'SuggestModal', 'MarkdownRenderer', 'MarkdownRenderChild'].map(name => [name, class {}]));
  shim.Events = class { trigger() {} on() {} };
  shim.Notice = class { hide() {} };
  shim.addIcon = () => {};
  shim.setIcon = () => {};
  if (overrides.SuggestModal) shim.SuggestModal = overrides.SuggestModal;
  if (overrides.Setting) shim.Setting = overrides.Setting;
  if (overrides.Menu) shim.Menu = overrides.Menu;
  if (overrides.Notice) shim.Notice = overrides.Notice;
  // Obsidian supplies CodeMirror at runtime; these tests never build an editor.
  const stub = () => ({});
  const codemirror = {
    StateField: { define: stub }, StateEffect: { define: stub }, RangeSet: { empty: {} },
    EditorView: { decorations: { from: stub }, editorAttributes: { from: stub } },
    Decoration: { none: {}, line: stub, mark: stub, set: stub }, ViewPlugin: { fromClass: stub },
    GutterMarker: class {}, gutter: stub,
  };
  const module = { exports: {} };
  vm.runInNewContext('(function(){' + fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8') +
    '\nmodule.exports.Store = WorktreeStore; module.exports.SettingTab = WorktreeSettingTab; module.exports.View = WorktreeView;})()', {
      require: name => name === 'obsidian' ? shim : name.startsWith('@codemirror/') ? codemirror : overrides[name] || require(name), module, console,
      document: { body: { addClass() {}, removeClass() {} } },
      window: overrides.window,
      navigator: overrides.navigator,
      ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
      MutationObserver: class { observe() {} disconnect() {} },
    });
  return module.exports;
}

test('a new linked worktree shows its creation age even when HEAD is two days old', async (t) => {
  const f = fixture(t);
  const created = Date.now();
  const commitDate = new Date(created - 2 * 24 * 60 * 60 * 1000).toISOString();
  const git = (...args) => execFileSync('git', ['-C', f.sourceWorktree, ...args], {
    encoding: 'utf8', stdio: 'pipe', env: { ...process.env, GIT_COMMITTER_DATE: commitDate },
  });
  git('init', '-b', 'main');
  git('add', 'Notes/note.md');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'base');
  fs.rmSync(f.targetWorktree, { recursive: true });
  git('worktree', 'add', '-b', 'feature', f.targetWorktree);
  const gitDir = path.join(f.sourceWorktree, '.git', 'worktrees', 'feature');
  let birthtimeMs = created;
  const { Store, View } = pluginModule({ fs: { ...fs, promises: { ...fs.promises,
    async stat(file) {
      assert.equal(file, gitDir);
      return { birthtimeMs, ctimeMs: created + 1 };
    },
  } } });
  const plugin = { settings: { repoPath: f.sourceWorktree }, updateWorktreeStatus() {} };
  plugin.store = new Store(plugin);
  const view = new View(null, plugin);
  view.staleEl = { hide() {} };
  view.liveEl = view.footerEl = { setText() {} };
  const label = {
    setText(value) { this.text = value; },
    setAttribute(name, value) { this[name] = value; },
  };
  view.rowEls.set(f.targetWorktree, { freshEl: label });

  await plugin.store.refresh();
  assert.equal(plugin.store.lastError, null);
  const [main, linked] = plugin.store.state.worktrees;
  assert.equal(linked.head, main.head);
  assert.equal(linked.createdTs, created);
  assert.equal(linked.commitSubject, 'base');
  view.patchPresence();
  assert.match(label.text, /^created (just now|\d+s ago)$/);
  assert.equal(label.title, 'last commit 2d ago');

  birthtimeMs = created + 1; // Filesystems can report ctime instead of birthtime.
  await plugin.store.refresh();
  assert.equal(plugin.store.lastError, null);
  view.patchPresence();
  assert.equal(label.text, 'last commit 2d ago');
  assert.equal(label.title, '');
});

test('panel and picker lists pin main and sort by checkout creation before scanning files', async (t) => {
  const f = fixture(t);
  const run = (...args) => execFileSync('git', ['-C', f.sourceWorktree, ...args], { stdio: 'pipe' });
  run('init', '-b', 'main');
  run('add', 'Notes/note.md');
  run('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'base');
  const times = { a: 0, b: 20, c: 20, d: 10, e: 30 };
  for (const branch of Object.keys(times)) run('worktree', 'add', '-b', branch, path.join(f.dir, branch));
  // Git can write relative pointers to its per-worktree metadata.
  const file = path.join(f.dir, 'e', '.git');
  const dir = path.join(f.sourceWorktree, '.git', 'worktrees', 'e');
  fs.writeFileSync(file, 'gitdir: ' + path.relative(path.dirname(file), dir) + '\n');
  let picker;
  const Plugin = pluginModule({ SuggestModal: class {
    setPlaceholder() {}
    open() { picker = this; }
  }, fs: { ...fs, promises: { ...fs.promises,
    async stat(gitDir) {
      const branch = path.basename(gitDir);
      assert.equal(gitDir, path.join(f.sourceWorktree, '.git', 'worktrees', branch));
      return { birthtimeMs: times[branch], ctimeMs: 100 };
    },
  } } });
  const plugin = Object.create(Plugin.prototype);
  plugin.settings = { repoPath: f.sourceWorktree };
  const store = plugin.store = new Plugin.Store(plugin);
  const branches = rows => Array.from(rows, row => row.branch);
  await plugin.showWorktreePicker();
  const order = ['main', 'e', 'b', 'c', 'd', 'a'];
  assert.deepEqual(branches(store.state.worktrees), order);
  assert.deepEqual(branches(picker.getSuggestions('')), order);
  assert.ok(store.state.worktrees.every(row => row.changes === null));
  await store.refresh();
  assert.equal(store.lastError, null);
  assert.deepEqual(branches(store.state.worktrees), order);
  assert.ok(store.state.worktrees.every(row => row.changes.length === 0));
  times.a = 40;
  await store.refresh({ details: false });
  assert.deepEqual(branches(store.state.worktrees), ['main', 'a', 'e', 'b', 'c', 'd']);
});

test('list refresh ignores deleted Git registrations and awaits concurrent refreshes', async (t) => {
  const f = fixture(t);
  const git = (...args) => execFileSync('git', ['-C', f.sourceWorktree, ...args], { encoding: 'utf8', stdio: 'pipe' });
  git('init', '-b', 'master'); git('add', 'Notes/note.md');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fixture');
  fs.rmSync(f.targetWorktree, { recursive: true });
  git('worktree', 'add', '-b', 'feature', f.targetWorktree);
  fs.rmSync(f.targetWorktree, { recursive: true });
  const { Store } = pluginModule();
  const store = new Store({ settings: { repoPath: f.sourceWorktree }, updateWorktreeStatus() {} });
  const one = store.refresh(); const two = store.refresh();
  await two;
  assert.equal(store.refreshPromise, null, 'second caller waits for the real refresh');
  assert.equal(store.staleSince, null);
  assert.equal(store.state.worktrees.length, 1);
  assert.equal(store.state.worktrees[0].path, f.sourceWorktree);
  await one;
  store.plugin.settings.repoPath = '';
  store.plugin.app = { vault: { adapter: { getBasePath: () => f.targetVault } } };
  assert.equal(store.repoPath(), f.sourceWorktree, 'Git remains anchored to the main checkout after deletion');
});

test('the list stays usable during a slow scan and a newer list wins over its results', async (t) => {
  const f = fixture(t);
  const run = (...args) => execFileSync('git', ['-C', f.sourceWorktree, ...args], { stdio: 'pipe' });
  run('init', '-b', 'main');
  run('add', 'Notes/note.md');
  run('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fixture');
  const branches = ['main', 'a', 'b', 'c', 'd', 'e'];
  for (const branch of branches.slice(1)) run('worktree', 'add', '-b', branch, path.join(f.dir, branch));
  const { Store } = pluginModule();
  const store = new Store({ settings: { repoPath: f.sourceWorktree }, updateWorktreeStatus() {} });
  let release, started;
  const paused = new Promise(resolve => { release = resolve; });
  const scanning = new Promise(resolve => { started = resolve; });
  const load = store.loadChanges.bind(store);
  const active = new Set();
  let peak = 0;
  store.loadChanges = async (row, ...args) => {
    active.add(row.branch);
    peak = Math.max(peak, active.size);
    started();
    if (row.isMain) await paused;
    try { return await load(row, ...args); } finally { active.delete(row.branch); }
  };
  const scan = store.refresh();
  await scanning;
  try {
    assert.deepEqual(Array.from(store.state.worktrees, row => row.branch).sort(), [...branches].sort());
    assert.ok(store.state.worktrees.every(row => row.changes === null));
    run('worktree', 'remove', path.join(f.dir, 'e'));
    await store.refresh({ details: false });
    assert.equal(store.lastError, null);
    assert.equal(store.state.worktrees.length, 5);
    assert.ok(active.has('main'));
  } finally { release(); }
  await scan;
  assert.equal(store.lastError, null);
  assert.equal(store.state.worktrees.length, 5);
  assert.ok(store.state.worktrees.every(row => row.changes.length === 0), 'keep results for surviving rows');
  await store.refresh();
  assert.equal(store.lastError, null);
  assert.deepEqual(Array.from(store.state.worktrees, row => row.branch).sort(), branches.slice(0, -1).sort());
  assert.ok(store.state.worktrees.every(row => row.changes.length === 0));
  assert.equal(peak, 4);
  assert.equal(active.size, 0);
});

test('startup can recover when a linked checkout disappears during the first commit lookup', async (t) => {
  const f = await tabSwitchFixture(t);
  const plugin = f.plugin;
  plugin.currentWorktreePath = f.targetWorktree;
  f.adapter.basePath = f.targetVault;
  const store = plugin.store = new plugin.constructor.Store(plugin);
  const loadCommits = store.loadCommits.bind(store);
  let removed = false;
  store.loadCommits = async (repo, rows) => {
    if (!removed) {
      f.run('worktree', 'remove', '--force', f.targetWorktree);
      removed = true;
    }
    return loadCommits(repo, rows);
  };
  let destination;
  plugin.switchWorktree = async row => { destination = row.path; };
  await store.refresh({ details: false });
  assert.ok(removed);
  assert.equal(store.repoPath(), f.sourceWorktree);
  await store.refresh({ details: false });
  assert.equal(store.lastError, null);
  assert.equal(store.state.worktrees.length, 1);
  assert.equal(destination, f.sourceWorktree);
});

test('a main commit keeps a linked row loaded and searchable while differences refresh', async (t) => {
  const f = await tabSwitchFixture(t);
  const { store, settings } = f.plugin;
  settings.title = 'largest';
  await store.refresh();
  assert.equal(store.lastError, null);
  const previous = store.state.worktrees[1];
  assert.equal(previous.largestChange.path, 'Notes/note.md');
  f.run('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'new main');
  const changes = [];
  store.trigger = (name, changed) => { if (name === 'change') changes.push([...changed]); };
  await store.refresh({ details: false });
  assert.equal(store.lastError, null);
  assert.equal(store.state.worktrees[0].commitSubject, 'new main');
  assert.equal(store.state.worktrees[1], previous);
  await store.refresh();
  assert.equal(store.lastError, null);
  assert.deepEqual(changes, [[f.sourceWorktree]]);
});

test('a commit mid-scan retries the changed checkout and keeps other results', async t => {
  const f = await tabSwitchFixture(t);
  const { store } = f.plugin;
  const load = store.loadChanges.bind(store);
  const calls = new Map();
  fs.writeFileSync(path.join(f.sourceVault, 'new.md'), 'extra');
  store.loadChanges = async (row, ...args) => {
    const count = (calls.get(row.path) || 0) + 1;
    calls.set(row.path, count);
    const result = await load(row, ...args);
    if (!row.isMain && count === 1) {
      f.run('-C', row.path, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
        'commit', '-am', 'commit during scan');
      await store.refresh({ details: false });
    }
    return result;
  };
  await store.refresh();
  assert.equal(store.lastError, null);
  const [main, linked] = store.state.worktrees;
  assert.equal(main.changes[0].path, 'Notes/new.md');
  assert.equal(linked.commitSubject, 'commit during scan');
  assert.equal(calls.get(main.path), 1);
  assert.equal(calls.get(linked.path), 2);
  assert.equal(linked.changes[0].path, 'Notes/note.md');
});

test('the full switch command leaves a deleted current worktree without spawning Git in it', async (t) => {
  const f = await liveFixture(t);
  const git = (...args) => execFileSync('git', ['-C', f.targetWorktree, ...args], { encoding: 'utf8', stdio: 'pipe' });
  git('init', '-b', 'master'); git('add', 'Notes/note.md');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fixture');
  const Plugin = pluginModule();
  const plugin = Object.create(Plugin.prototype);
  plugin.currentWorktreePath = f.sourceWorktree;
  plugin.worktreeTabs = new Map();
  plugin.updateWorktreeStatus = () => {};
  plugin.app = { vault: f.vault, metadataCache: f.cache,
    workspace: { iterateAllLeaves() {}, activeLeaf: null, getActiveFile() { return null; }, trigger() {} } };
  plugin.store = { repoPath: () => f.targetWorktree, refresh: async () => {}, staleSince: null,
    state: { worktrees: [{ path: f.targetWorktree, branch: 'master' }] }, trigger() {} };
  f.adapter[Symbol.for('worktree-switcher.root-routing')] = { home: f.targetVault, configDir: '.obsidian' };
  fs.rmSync(f.sourceWorktree, { recursive: true });
  await plugin.switchWorktree({ path: f.targetWorktree });
  assert.equal(f.adapter.getBasePath(), f.targetVault);
  assert.equal(plugin.currentWorktreePath, f.targetWorktree);
  assert.equal(plugin.switching, false);
  assert.equal(fs.existsSync(f.sourceWorktree), false);
});

test('list checks preserve file scan errors and a changed label gets its own scan', async (t) => {
  const f = await tabSwitchFixture(t);
  const { store, settings } = f.plugin;
  const load = store.loadChanges.bind(store);
  store.loadChanges = async () => { throw new Error('diff failed'); };
  await store.refresh();
  assert.match(store.lastError.message, /diff failed/);
  await store.refresh({ details: false });
  assert.equal(store.listError, null);
  assert.ok(store.staleSince);
  assert.match(store.lastError.message, /diff failed/);

  let release, started;
  const scanning = new Promise(resolve => { started = resolve; });
  const pause = new Promise(resolve => { release = resolve; });
  store.loadChanges = async (...args) => { started(); await pause; return load(...args); };
  const first = store.refresh();
  await scanning;
  settings.title = 'largest';
  const second = store.refresh();
  release();
  await Promise.all([first, second]);
  assert.equal(store.lastError, null);
  assert.equal(store.staleSince, null);
  assert.equal(store.state.worktrees[1].largestChange.path, 'Notes/note.md');
});

test('a worktree deleted during a later Git query does not break other rows', async (t) => {
  const f = fixture(t);
  const git = (...args) => execFileSync('git', ['-C', f.sourceWorktree, ...args], { encoding: 'utf8', stdio: 'pipe' });
  git('init', '-b', 'master'); git('add', 'Notes/note.md');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fixture');
  fs.rmSync(f.targetWorktree, { recursive: true });
  git('worktree', 'add', '-b', 'feature', f.targetWorktree);
  const childProcess = require('node:child_process');
  let deleted = false;
  const execFile = (...args) => childProcess.execFile(...args);
  const { promisify } = require('node:util');
  execFile[promisify.custom] = async (command, args, options) => {
    if (options.cwd === f.targetWorktree && args.includes('diff')) {
      fs.rmSync(f.targetWorktree, { recursive: true }); deleted = true;
    }
    return promisify(childProcess.execFile)(command, args, options);
  };
  const Plugin = pluginModule({ child_process: { execFile } });
  const store = new Plugin.Store({ settings: { repoPath: f.sourceWorktree }, updateWorktreeStatus() {} });
  await store.refresh();
  assert.equal(deleted, true);
  assert.equal(store.staleSince, null);
  assert.equal(store.state.worktrees.length, 1);
  assert.equal(store.state.worktrees[0].path, f.sourceWorktree);
});

test('unrelated worktree history does not block switching', async (t) => {
  const f = await liveFixture(t);
  const run = (...args) => execFileSync('git', ['-C', f.sourceWorktree, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
  run('init', '-b', 'main');
  run('add', 'Notes/note.md');
  run('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fixture');
  const independent = run('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit-tree', run('rev-parse', 'HEAD^{tree}'), '-m', 'Independent hello');
  run('update-ref', 'refs/heads/pages', independent);
  fs.rmSync(f.targetWorktree, { recursive: true });
  run('worktree', 'add', f.targetWorktree, 'pages');
  fs.writeFileSync(path.join(f.targetVault, 'note.md'), 'Hello from the independent worktree');
  const refs = run('show-ref');
  const Plugin = pluginModule();
  const plugin = Object.create(Plugin.prototype);
  Object.assign(plugin, { settings: { repoPath: f.sourceWorktree }, currentWorktreePath: f.sourceWorktree,
    worktreeTabs: new Map(), updateWorktreeStatus() {},
    app: { vault: f.vault, metadataCache: f.cache, workspace: { iterateAllLeaves() {}, activeLeaf: null, getActiveFile() { return null; }, trigger() {} } } });
  plugin.store = new Plugin.Store(plugin);
  await plugin.store.refresh();
  assert.equal(plugin.store.staleSince, null);
  assert.equal(plugin.store.state.worktrees.length, 2);
  const target = plugin.store.state.worktrees.find(row => row.branch === 'pages');
  assert.equal(target.diffTarget, 'HEAD');
  assert.equal(target.changes[0].path, 'Notes/note.md');
  await plugin.switchWorktree(target);
  assert.equal(f.adapter.getBasePath(), f.targetVault);
  assert.equal(fs.readFileSync(f.adapter.getFullRealPath('note.md'), 'utf8'), 'Hello from the independent worktree');
  await plugin.switchWorktree(plugin.store.state.worktrees.find(row => row.branch === 'main'));
  assert.equal(f.adapter.getBasePath(), f.sourceVault);
  assert.equal(run('show-ref'), refs);
});

test('hidden-file settings control main-worktree change events', async (t) => {
  const f = fixture(t);
  const run = (...args) => execFileSync('git', ['-C', f.sourceWorktree, ...args], { encoding: 'utf8', stdio: 'pipe' });
  run('init', '-b', 'main'); run('add', 'Notes/note.md');
  run('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fixture');
  const { Store } = pluginModule();
  const store = new Store({ settings: { repoPath: f.sourceWorktree, showHiddenFiles: true }, updateWorktreeStatus() {} });
  const events = [];
  store.trigger = name => events.push(name);
  await store.refresh();
  assert.equal(store.state.worktrees[0].changes.length, 0);
  events.length = 0;
  fs.writeFileSync(path.join(f.sourceWorktree, '.hidden-note'), 'Hello from a hidden note');
  await store.refresh();
  assert.equal(events.filter(name => name === 'change').length, 1);
  assert.equal(store.state.worktrees[0].changes[0].path, '.hidden-note');
  events.length = 0;
  store.plugin.settings.showHiddenFiles = false;
  await store.refresh();
  assert.equal(events.filter(name => name === 'change').length, 1);
  assert.equal(store.state.worktrees[0].changes.length, 0);
  events.length = 0;
  fs.writeFileSync(path.join(f.sourceWorktree, '.another-hidden-note'), 'Hidden by the setting');
  await store.refresh();
  assert.equal(events.filter(name => name === 'change').length, 0);
});

for (const branch of ['main', 'master', 'trunk']) {
  test(`background refresh switches from a deleted active worktree to ${branch}`, async (t) => {
    const f = await liveFixture(t);
    const run = (...args) => execFileSync('git', ['-C', f.sourceWorktree, ...args], { encoding: 'utf8', stdio: 'pipe' });
    run('init', '-b', branch); run('add', 'Notes/note.md');
    run('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fixture');
    fs.rmSync(f.targetWorktree, { recursive: true });
    run('worktree', 'add', '-b', 'feature', f.targetWorktree);
    fs.writeFileSync(path.join(f.targetVault, 'note.md'), 'Feature content');
    const Plugin = pluginModule();
    const plugin = Object.create(Plugin.prototype);
    Object.assign(plugin, { settings: { repoPath: '', mainBranch: branch === 'trunk' ? branch : '' },
      currentWorktreePath: f.sourceWorktree, worktreeTabs: new Map(), updateWorktreeStatus() {},
      app: { vault: f.vault, metadataCache: f.cache,
        workspace: { iterateAllLeaves() {}, activeLeaf: null, getActiveFile() { return null; }, trigger() {} } } });
    plugin.store = new Plugin.Store(plugin);
    await plugin.store.refresh();
    await plugin.switchWorktree(plugin.store.state.worktrees.find(row => row.branch === 'feature'));
    assert.equal(f.adapter.getBasePath(), f.targetVault);
    const tabStates = [];
    if (branch === 'main') {
      const state = { type: 'markdown', state: { file: 'note.md' } };
      const leaf = {
        view: { file: { path: 'note.md' }, editor: { getValue: () => 'Unsaved editor text' },
          async save() { assert.fail('a deleted source must not be saved or recreated'); } },
        getViewState: () => state,
        async setViewState(next) {
          tabStates.push(next.type);
          assert.equal(f.adapter.getBasePath(), next.type === 'empty' ? f.targetVault : f.sourceVault,
            'editor clears before redirect and reopens afterward');
        },
      };
      plugin.app.workspace.iterateAllLeaves = callback => callback(leaf);
    }
    const refs = run('show-ref');
    // A real worktree removal unregisters it as well as deleting the folder.
    run('worktree', 'remove', '--force', f.targetWorktree);
    await plugin.store.refresh();
    assert.equal(plugin.currentWorktreePath, f.sourceWorktree);
    assert.equal(f.adapter.getBasePath(), f.sourceVault);
    assert.equal(fs.readFileSync(f.adapter.getFullRealPath('note.md'), 'utf8'), 'Unsaved-on-Git source note');
    assert.equal(fs.existsSync(f.targetWorktree), false);
    assert.equal(run('show-ref'), refs, 'automatic switching does not modify Git refs');
    assert.equal(plugin.autoSwitchError, null);
    if (branch === 'main') {
      assert.deepEqual(tabStates, ['empty', 'markdown'], 'the current note stays open on main');
      const folder = path.join(f.sourceConfig, 'worktree-recovery');
      const files = fs.readdirSync(folder);
      assert.equal(files.length, 1);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(folder, files[0]), 'utf8')), {
        sourceVault: f.targetVault, recovered: [{ file: 'note.md', content: 'Unsaved editor text' }],
      });
    }
  });
}

test('automatic switching prefers main over master and respects an explicit branch without guessing', async (t) => {
  const f = fixture(t);
  fs.rmSync(f.targetWorktree, { recursive: true });
  const Plugin = pluginModule();
  const plugin = Object.create(Plugin.prototype);
  const chosen = [];
  Object.assign(plugin, { settings: { mainBranch: '' }, currentWorktreePath: f.targetWorktree,
    app: { vault: { adapter: { getBasePath: () => f.targetVault } } },
    store: { state: { worktrees: [
      { path: f.sourceWorktree, branch: 'master' },
      { path: f.sourceWorktree, branch: 'main' },
      { path: f.dir, branch: 'trunk', bare: true },
    ] } },
    async switchWorktree(row) { chosen.push(row.branch); } });
  await plugin.autoSwitchDeletedWorktree();
  assert.deepEqual(chosen, ['main']);
  plugin.settings.mainBranch = 'trunk';
  await plugin.autoSwitchDeletedWorktree();
  assert.match(plugin.autoSwitchError, /No surviving worktree for trunk/);
  assert.deepEqual(chosen, ['main'], 'an explicit branch never falls back to another branch');
  plugin.settings.mainBranch = 'master';
  await plugin.autoSwitchDeletedWorktree();
  assert.deepEqual(chosen, ['main', 'master']);
  assert.equal(plugin.autoSwitchError, null);
  plugin.switching = true;
  await plugin.autoSwitchDeletedWorktree();
  assert.deepEqual(chosen, ['main', 'master'], 'recovery does not interrupt a switch');
});

test('deleting an inactive worktree does not switch away from the active vault', async (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.sourceWorktree, '.git'));
  fs.rmSync(f.targetWorktree, { recursive: true });
  const Plugin = pluginModule();
  const plugin = Object.create(Plugin.prototype);
  Object.assign(plugin, { currentWorktreePath: f.sourceWorktree,
    app: { vault: { adapter: { getBasePath: () => f.sourceVault } } },
    async switchWorktree() { assert.fail('must keep the active vault'); } });
  await plugin.autoSwitchDeletedWorktree();
  assert.equal(plugin.currentWorktreePath, f.sourceWorktree);
});

test('startup, the picker and closed-panel polls skip file scans and still detect deletion', async (t) => {
  const f = await liveFixture(t);
  const run = (...args) => execFileSync('git', ['-C', f.sourceWorktree, ...args], { stdio: 'pipe' });
  run('init', '-b', 'main'); run('add', 'Notes/note.md');
  run('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fixture');
  fs.rmSync(f.targetWorktree, { recursive: true });
  run('worktree', 'add', '-b', 'feature', f.targetWorktree);
  run('worktree', 'add', '-b', 'other', path.join(f.dir, 'other'));
  run('-C', f.targetWorktree, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '--allow-empty', '-m', 'Special subject');
  const calls = [];
  const { promisify } = require('node:util');
  const realExec = promisify(require('node:child_process').execFile);
  function execFile() {}
  execFile[promisify.custom] = (command, args, options) => {
    calls.push(args[1]);
    return realExec(command, args, options);
  };
  let picker;
  const timers = new Map();
  const Plugin = pluginModule({ child_process: { execFile }, SuggestModal: class {
    setPlaceholder() {}
    open() { picker = this; }
  }, window: {
    setInterval(callback, ms) { assert.equal(ms, 4000); timers.set(1, callback); return 1; },
    clearInterval(id) { timers.delete(id); },
    setTimeout() { return 0; }, clearTimeout() {},
  } });
  const plugin = Object.create(Plugin.prototype);
  f.vault.on = () => {};
  Object.assign(plugin, { app: { vault: f.vault, metadataCache: f.cache,
    workspace: { on() {}, iterateAllLeaves() {} } },
    async loadData() { return {}; }, registerDomEvent() {}, registerView() {}, registerEvent() {}, registerEditorExtension() {}, registerMarkdownPostProcessor() {},
    addSettingTab() {}, addRibbonIcon() {}, addCommand() {}, registerInterval() {},
    addStatusBarItem() { return { addClass() {}, setAttribute() {}, setText() {} }; } });
  await plugin.onload();
  assert.equal(plugin.store.lastError, null);
  assert.deepEqual(calls.splice(0), ['rev-parse', 'worktree', 'log']);
  assert.deepEqual(Object.fromEntries(plugin.store.state.worktrees.map(row => [row.branch, row.commitSubject])),
    { main: 'fixture', feature: 'Special subject', other: 'fixture' });
  await plugin.showWorktreePicker();
  assert.deepEqual(Array.from(picker.getSuggestions(' SPECIAL '), row => row.branch), ['feature']);
  assert.deepEqual(calls.splice(0), ['worktree']);
  assert.equal(plugin.store.subscribers, 1, 'plugin holds a subscription without any panel');
  assert.equal(timers.size, 1);
  plugin.store.acquire();
  await plugin.store.refreshPromise;
  assert.equal(plugin.store.lastError, null);
  assert.equal(calls.filter(name => name === 'status').length, 3);
  assert.equal(calls.filter(name => name === 'diff').length, 3);
  assert.ok(!calls.includes('log'), 'the open panel reuses the commit labels');
  plugin.store.release();
  assert.equal(timers.size, 1, 'closing the last panel leaves recovery polling active');
  calls.length = 0;
  plugin.currentWorktreePath = f.targetWorktree;
  f.adapter.basePath = f.targetVault;
  let switched;
  plugin.switchWorktree = async row => { switched = row.branch; };
  run('worktree', 'remove', f.targetWorktree);
  await timers.get(1)();
  assert.deepEqual(calls, ['worktree']);
  assert.equal(switched, 'main');
  assert.equal(plugin.store.state.worktrees.length, 2);
  plugin.onunload();
  assert.equal(timers.size, 0);
});

test('failed automatic switches do not touch editors again on every poll', async (t) => {
  const f = fixture(t);
  fs.rmSync(f.targetWorktree, { recursive: true });
  const Plugin = pluginModule();
  const plugin = Object.create(Plugin.prototype);
  let attempts = 0;
  Object.assign(plugin, { settings: { mainBranch: '' }, currentWorktreePath: f.targetWorktree,
    app: { vault: { adapter: { getBasePath: () => f.targetVault } } },
    store: { state: { worktrees: [{ path: f.sourceWorktree, branch: 'main', head: 'first' }] } },
    async switchWorktree() { attempts++; throw new Error('simulated adapter failure'); } });
  await plugin.autoSwitchDeletedWorktree();
  await plugin.autoSwitchDeletedWorktree();
  assert.equal(attempts, 1);
  assert.match(plugin.autoSwitchError, /simulated adapter failure/);
  plugin.store.state.worktrees[0].head = 'second';
  await plugin.autoSwitchDeletedWorktree();
  assert.equal(attempts, 2, 'a changed target allows a new attempt');
  plugin.autoSwitchAttempt = null;
  fs.rmSync(f.sourceVault, { recursive: true });
  await plugin.autoSwitchDeletedWorktree();
  assert.equal(attempts, 2, 'a missing destination vault fails before a switch starts');
  assert.match(plugin.autoSwitchError, /does not contain a vault/);
});

test('an in-flight refresh cannot start an automatic switch after unload', async (t) => {
  const f = fixture(t);
  fs.rmSync(f.targetWorktree, { recursive: true });
  const Plugin = pluginModule();
  const plugin = Object.create(Plugin.prototype);
  Object.assign(plugin, { settings: { mainBranch: '' }, currentWorktreePath: f.targetWorktree,
    app: { vault: { adapter: { getBasePath: () => f.targetVault } } },
    async switchWorktree() { assert.fail('unloaded plugins must not switch'); } });
  plugin.store = new Plugin.Store(plugin);
  plugin.store.state = { worktrees: [{ path: f.sourceWorktree, branch: 'main' }] };
  let finish;
  plugin.store.refreshList = () => new Promise(resolve => { finish = () => resolve(plugin.store.state); });
  const refresh = plugin.store.refresh();
  plugin.onunload();
  finish();
  await refresh;
  assert.equal(plugin.autoSwitchAttempt, undefined);
});

test('main branch edits apply on blur or Enter, never while typing', async () => {
  const fields = new Map();
  class Setting {
    setName(name) { this.name = name; return this; }
    setDesc() { return this; }
    addText(callback) {
      const field = { value: '', events: {},
        setPlaceholder() { return this; }, setValue(value) { this.value = value; return this; },
        onChange(callback) { this.change = callback; return this; }, getValue() { return this.value; } };
      field.inputEl = { field, blur: () => { field.blurPromise = field.events.blur(); } };
      fields.set(this.name, field);
      callback(field);
      return this;
    }
    addToggle(callback) {
      callback({ setValue() { return this; }, onChange() { return this; } });
      return this;
    }
    addDropdown(callback) {
      callback({ addOptions() { return this; }, setValue() { return this; }, onChange() { return this; } });
      return this;
    }
  }
  const Plugin = pluginModule({ Setting });
  let saves = 0;
  let refreshes = 0;
  const plugin = { settings: { repoPath: '', mainBranch: 'main', showHiddenFiles: false },
    registerDomEvent(input, name, callback) { input.field.events[name] = callback; },
    async saveData() { saves++; }, store: { async refresh() { refreshes++; } } };
  const tab = new Plugin.SettingTab({}, plugin);
  tab.containerEl = { empty() {} };
  tab.display();
  const field = fields.get('Main branch');
  field.value = 'dev';
  if (field.change) await field.change('dev');
  assert.equal(plugin.settings.mainBranch, 'main', 'a prefix cannot become the switch target');
  assert.equal(saves, 0);
  assert.equal(refreshes, 0);
  field.value = 'develop';
  await field.events.blur();
  assert.equal(plugin.settings.mainBranch, 'develop');
  assert.equal(refreshes, 1);
  field.value = 'trunk';
  field.events.keydown({ key: 'Enter' });
  await field.blurPromise;
  assert.equal(plugin.settings.mainBranch, 'trunk');
  assert.equal(refreshes, 2);
});

test('worktree title and subtitle show the chosen detail and reject unknown settings', () => {
  const row = { path: '/repos/.worktrees/t3-0e86b2b1', branch: 't3/label', head: 'abcdef0123', commitSubject: 'Show branch labels',
    largestChange: { status: 'M', path: 'Papers/Big note.md', lines: 40 } };
  assert.equal(worktreeLine(row, 'branch'), 't3/label');
  assert.equal(worktreeLine({ ...row, branch: undefined }, 'branch'), '(detached @ abcdef01)');
  assert.equal(worktreeLine(row, 'largest'), 'Big note.md');
  assert.equal(worktreeLine({ ...row, largestChange: null }, 'largest'), null);
  assert.equal(worktreeLine(row, 'commit'), 'Show branch labels');
  assert.equal(worktreeLine(row, 'folder'), 't3-0e86b2b1');
  assert.equal(worktreeLine(row, 'path'), '/repos/.worktrees/t3-0e86b2b1');
  assert.equal(worktreeLine(row, 'none'), null);
  assert.equal(worktreeLine({ ...row, commitSubject: '' }, 'commit'), null);
  assert.throws(() => worktreeLine(row, 'size'), /Unknown worktree line/);
  // The bold title falls back to the branch name instead of going blank.
  assert.equal(worktreeTitle(row, 'largest'), 'Big note.md');
  assert.equal(worktreeTitle({ ...row, largestChange: null }, 'largest'), 't3/label');
  assert.throws(() => worktreeTitle(row, 'none'), /Unknown worktree title/);
  const bare = { path: '/repos/project.git', bare: true };
  assert.equal(worktreeTitle(bare, 'folder'), 'project.git', 'bare rows follow the title setting');
  assert.equal(worktreeTitle(bare, 'commit'), '(bare)');
});

test('copy menu lists each worktree detail and skips empty ones', () => {
  const row = { path: '/repos/.worktrees/t3-0e86b2b1', branch: 't3/label', head: 'abcdef0123456789', commitSubject: 'Show branch labels',
    largestChange: { status: 'M', path: 'Papers/Big note.md', lines: 40 } };
  assert.deepEqual(worktreeCopyItems(row).map(item => [item.label, item.value]), [
    ['Path', '/repos/.worktrees/t3-0e86b2b1'],
    ['Folder name', 't3-0e86b2b1'],
    ['Branch name', 't3/label'],
    ['Commit hash', 'abcdef0123456789'],
    ['Short commit hash', 'abcdef01'],
    ['Last commit message', 'Show branch labels'],
    ['Most-changed file', 'Papers/Big note.md'],
  ]);
  const detached = { path: '/repos/main', head: 'abcdef0123456789', commitSubject: '', largestChange: null };
  assert.deepEqual(worktreeCopyItems(detached).map(item => item.label),
    ['Path', 'Folder name', 'Commit hash', 'Short commit hash']);
  assert.deepEqual(worktreeCopyItems({ path: '/repos/project.git', bare: true }).map(item => item.label), ['Path', 'Folder name']);
  assert.throws(() => worktreeCopyItems({ branch: 'main' }), /needs a path/);
});

test('each panel row opens a copy menu that writes the chosen detail to the clipboard', async () => {
  const menus = [];
  class Menu {
    constructor() { this.items = []; menus.push(this); }
    addItem(build) {
      const item = { setTitle(t) { this.title = t; return this; }, setIcon() { return this; }, onClick(fn) { this.run = fn; return this; } };
      build(item);
      this.items.push(item);
      return this;
    }
    showAtPosition(position) { this.position = position; }
  }
  const notices = [];
  const hidden = [];
  class Notice { constructor(text) { this.text = text; notices.push(text); } hide() { hidden.push(this.text); } }
  const copied = [];
  const navigator = { clipboard: { writeText: async (text) => { copied.push(text); } } };
  const { View } = pluginModule({ Menu, Notice, navigator });
  const rows = [
    { path: '/repo/main', branch: 'main', head: '1111111122222222', isMain: true, changes: [] },
    { path: '/repo/topic', branch: 'feature', head: '3333333344444444', commitSubject: 'Edit notes', changes: [] },
  ];
  const plugin = { store: { state: { repo: '/repo', worktrees: rows } }, currentWorktreePath: rows[0].path,
    settings: { title: 'branch', subtitle: 'path' } };
  const view = new View(null, plugin);
  const element = () => ({
    value: '', children: [], classes: [],
    createEl(tag, options) {
      const child = element();
      child.textContent = options?.text;
      child.classes = (options?.cls || '').split(' ');
      child.value = options?.value || '';
      this.children.push(child);
      return child;
    },
    createDiv(options) { return this.createEl('div', options); },
    createSpan(options) { return this.createEl('span', options); },
    setText(text) { this.textContent = text; },
    setAttribute(name, value) { this[name] = value; },
    getAttribute(name) { return this[name]; },
    getBoundingClientRect() { return { left: 10, bottom: 20 }; },
    empty() { this.children = []; },
    hide() {}, appendChild() {}, addClass() {}, toggleClass() {},
  });
  view.contentEl = element();
  view.renderShell();
  view.renderRows(null);
  const find = (el, cls) => el.classes.includes(cls) ? el : el.children.map(c => find(c, cls)).find(Boolean);
  const topic = view.rowEls.get(rows[1].path).rowEl;
  const copyBtn = find(topic, 'worktree-copy-button');
  assert.ok(copyBtn, 'the row has a copy button');
  assert.equal(copyBtn['aria-label'], 'Copy details of feature worktree');
  // The menu reads the latest row, not the one the button was built with.
  rows[1] = { ...rows[1], head: '5555555566666666' };
  let propagated = true;
  copyBtn.onclick({ stopPropagation() { propagated = false; } });
  assert.equal(propagated, false, 'copying does not expand the row');
  assert.equal(menus.length, 1);
  assert.deepEqual({ ...menus[0].position }, { x: 10, y: 20 });
  assert.deepEqual(menus[0].items.map(item => item.title), ['Copy path', 'Copy folder name', 'Copy branch name',
    'Copy commit hash', 'Copy short commit hash', 'Copy last commit message']);
  await menus[0].items[2].run();
  await menus[0].items[3].run();
  assert.deepEqual(copied, ['feature', '5555555566666666']);
  assert.equal(notices.at(-1), 'Copied commit hash: 5555555566666666');
  assert.deepEqual(hidden, ['Copied branch name: feature'], 'a new copy notice replaces the last one');
  navigator.clipboard.writeText = async () => { throw new Error('denied'); };
  await menus[0].items[0].run();
  assert.equal(notices.at(-1), 'Cannot copy path: denied');
  assert.ok(find(view.rowEls.get(rows[0].path).rowEl, 'worktree-copy-button'), 'the current worktree can be copied too');
});

test('panel search keeps the selector, filter and expanded rows intact across refreshes', () => {
  const { View } = pluginModule();
  const rows = [
    { path: '/repo/main', branch: 'main', isMain: true, changes: [] },
    { path: '/repo/topic folder', branch: 'feature', commitSubject: 'Edit notes', changes: null },
  ];
  const plugin = { store: { state: { repo: '/repo', worktrees: rows } }, currentWorktreePath: rows[0].path,
    settings: { title: 'branch', subtitle: 'largest' } };
  const view = new View(null, plugin);
  const element = () => ({
    value: '', children: [],
    createEl(tag, options) {
      const child = element();
      child.textContent = options?.text;
      child.value = options?.value || '';
      this.children.push(child);
      return child;
    },
    createDiv(options) { return this.createEl('div', options); },
    createSpan(options) { return this.createEl('span', options); },
    setText(text) { this.textContent = text; },
    setAttribute(name, value) { this[name] = value; },
    getAttribute(name) { return this[name]; },
    empty() { this.children = []; },
    hide() {}, appendChild() {}, addClass() {}, toggleClass() {},
  });
  view.contentEl = element();
  view.renderShell();
  view.expandedPaths.add(rows[1].path);
  view.renderRows(null);
  const input = view.searchEl;
  const topic = view.rowEls.get(rows[1].path).rowEl;
  const details = () => topic.children.at(-1).children;
  assert.equal(details()[0].textContent, 'Loading changes…');
  const visible = () => Array.from(view.rowEls.values()).filter(info => !info.rowEl.hidden).map(info => info.row.branch);
  const type = query => { input.value = query; input.oninput(); return visible(); };
  assert.deepEqual(type(' MAIN '), ['main']);
  assert.deepEqual(type('FeAture'), ['feature']);
  assert.deepEqual(type('topic folder'), ['feature']);
  assert.deepEqual(type('edit notes'), ['feature']);
  assert.deepEqual(type('draft.md'), []);
  assert.equal(view.searchStatusEl.textContent, 'No matching worktrees.');
  const change = { status: 'M', path: 'Notes/Draft.md', lines: 2 };
  rows[1] = { ...rows[1], largestChange: change, changes: [change] };
  view.renderRows(new Set([rows[1].path]));
  assert.equal(view.searchEl, input);
  assert.equal(input.value, 'draft.md');
  assert.deepEqual(visible(), ['feature']);
  assert.equal(view.searchStatusEl.textContent, '1 of 2 worktrees');
  assert.equal(view.worktreeSelect.value, rows[0].path);
  assert.equal(view.worktreeSelect.children.length, 2);
  assert.equal(details()[0].children[1].textContent, 'Notes/Draft.md');
  plugin.settings.subtitle = 'path';
  view.renderRows(null);
  assert.deepEqual(visible(), [], 'a hidden most-changed label no longer matches');
  input.onkeydown({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(input.value, '');
  assert.deepEqual(visible(), ['main', 'feature']);
  assert.equal(view.footerEl.hidden, false);
  assert.equal(view.rowEls.get(rows[1].path).rowEl, topic);
});

test('a path that name-status lists without a line diff counts as zero lines', async (t) => {
  const f = fixture(t);
  const git = (...args) => execFileSync('git', ['-C', f.sourceWorktree, ...args], { encoding: 'utf8', stdio: 'pipe' });
  git('init', '-b', 'main');
  git('config', 'diff.autoRefreshIndex', 'false');
  fs.writeFileSync(path.join(f.sourceWorktree, '.gitattributes'), '* text\n');
  fs.writeFileSync(path.join(f.sourceVault, 'base.md'), 'one\ntwo\n');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'base');
  fs.writeFileSync(path.join(f.sourceVault, 'base.md'), 'one\r\ntwo\r\n'); // Only line endings change.
  const { Store } = pluginModule();
  const plugin = { settings: { repoPath: f.sourceWorktree, title: 'largest', subtitle: 'path' }, updateWorktreeStatus() {} };
  plugin.store = new Store(plugin);
  await plugin.store.refresh();
  assert.equal(plugin.store.lastError, null);
  const main = plugin.store.state.worktrees[0];
  assert.ok(main.changes.some((change) => change.path === 'Notes/base.md'), 'name-status lists the file');
  assert.deepEqual({ ...main.largestChange }, { status: 'M', path: 'Notes/base.md', lines: 0 });
});

test('numstat parsing counts renames, spaces and binary files', () => {
  const out = '3\t1\tnotes/a b.md\0-\t-\timg.png\0' + '2\t2\t\0old.md\0new.md\0';
  assert.deepEqual([...parseNumstat(out)], [['notes/a b.md', 4], ['img.png', 0], ['new.md', 4]]);
  assert.throws(() => parseNumstat('garbage\0'), /Unexpected git numstat/);
  assert.throws(() => parseNumstat('1\t1\t\0old.md\0'), /ended inside a rename/);
  assert.equal(largestChange([]), null);
  assert.deepEqual(largestChange([{ path: 'b.md', lines: 5 }, { path: 'a.md', lines: 5 }, { path: 'c.md', lines: 2 }]),
    { path: 'a.md', lines: 5 });
  assert.throws(() => largestChange([{ path: 'a.md' }]), /Missing line count/);
});

test('most-changed file compares tracked diffs and untracked notes in a real worktree', async (t) => {
  const f = fixture(t);
  const git = (...args) => execFileSync('git', ['-C', f.sourceWorktree, ...args], { encoding: 'utf8', stdio: 'pipe' });
  git('init', '-b', 'main');
  fs.writeFileSync(path.join(f.sourceVault, 'small.md'), 'one\n');
  git('add', 'Notes');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'base');
  fs.rmSync(f.targetWorktree, { recursive: true });
  git('worktree', 'add', '-b', 'feature', f.targetWorktree);
  const run = (...args) => execFileSync('git', ['-C', f.targetWorktree, ...args], { encoding: 'utf8', stdio: 'pipe' });
  fs.writeFileSync(path.join(f.targetVault, 'small.md'), 'one\ntwo\nthree\n'); // +2 committed
  run('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-am', 'grow small');
  fs.writeFileSync(path.join(f.targetVault, 'note.md'), 'a\nb\nc\nd'); // 1 deleted + 4 added, uncommitted
  fs.writeFileSync(path.join(f.targetVault, 'draft note.md'), 'x\ny\nz\n'); // untracked, 3 lines
  const { Store } = pluginModule();
  const plugin = { settings: { repoPath: f.sourceWorktree, title: 'branch', subtitle: 'largest' }, updateWorktreeStatus() {} };
  plugin.store = new Store(plugin);
  await plugin.store.refresh();
  assert.equal(plugin.store.lastError, null);
  const linked = plugin.store.state.worktrees.find((row) => row.branch === 'feature');
  assert.deepEqual({ ...linked.largestChange }, { status: 'M', path: 'Notes/note.md', lines: 5 });

  fs.writeFileSync(path.join(f.targetVault, 'draft note.md'), 'x\n'.repeat(9));
  await plugin.store.refresh();
  const grown = plugin.store.state.worktrees.find((row) => row.branch === 'feature');
  assert.deepEqual({ ...grown.largestChange }, { status: '?', path: 'Notes/draft note.md', lines: 9 });

  // Git status shows a new folder as `Notes/New/`; its files still compete.
  fs.mkdirSync(path.join(f.targetVault, 'New', 'Deep'), { recursive: true });
  fs.writeFileSync(path.join(f.targetVault, 'New', 'Deep', 'big.md'), 'y\n'.repeat(12));
  fs.writeFileSync(path.join(f.targetVault, 'New', '.hidden.md'), 'h\n'.repeat(50)); // hidden files stay out
  await plugin.store.refresh();
  assert.equal(plugin.store.lastError, null);
  const nested = plugin.store.state.worktrees.find((row) => row.branch === 'feature');
  assert.ok(nested.changes.some((change) => change.path === 'Notes/New/'), 'the change list keeps the folder entry');
  assert.deepEqual({ ...nested.largestChange }, { status: '?', path: 'Notes/New/Deep/big.md', lines: 12 });

  // An untracked symlink counts as one line; its target is never read.
  const outside = path.join(f.dir, 'outside.md');
  fs.writeFileSync(outside, 'z\n'.repeat(100));
  fs.symlinkSync(outside, path.join(f.targetVault, 'link.md'));
  await plugin.store.refresh();
  assert.equal(plugin.store.state.worktrees.find((row) => row.branch === 'feature').largestChange.path, 'Notes/New/Deep/big.md');
  fs.rmSync(path.join(f.targetVault, 'New'), { recursive: true });
  fs.rmSync(path.join(f.targetVault, 'link.md'));

  // A folder name that looks like a Git pathspec is still taken literally.
  fs.mkdirSync(path.join(f.targetWorktree, ':(drafts)'));
  fs.writeFileSync(path.join(f.targetWorktree, ':(drafts)', 'draft.md'), 'w\n'.repeat(20));
  await plugin.store.refresh();
  assert.equal(plugin.store.lastError, null);
  assert.equal(plugin.store.state.worktrees.find((row) => row.branch === 'feature').largestChange.path, ':(drafts)/draft.md');

  // An unreadable untracked file drops out of the ranking without failing the refresh.
  const locked = path.join(f.targetWorktree, ':(drafts)', 'locked.md');
  fs.writeFileSync(locked, 'l\n'.repeat(30));
  fs.chmodSync(locked, 0);
  const warn = console.warn;
  console.warn = () => {};
  try { await plugin.store.refresh(); } finally { console.warn = warn; fs.chmodSync(locked, 0o644); }
  if (process.getuid?.() !== 0) { // root can read the file anyway
    assert.equal(plugin.store.lastError, null);
    assert.equal(plugin.store.state.worktrees.find((row) => row.branch === 'feature').largestChange.path, ':(drafts)/draft.md');
  }
  fs.rmSync(path.join(f.targetWorktree, ':(drafts)'), { recursive: true });

  Object.assign(plugin.settings, { title: 'largest', subtitle: 'path' }); // The title option needs counts too.
  await plugin.store.refresh();
  assert.equal(plugin.store.state.worktrees.find((row) => row.branch === 'feature').largestChange.path, 'Notes/draft note.md');

  plugin.settings.title = 'commit';
  await plugin.store.refresh();
  assert.equal(plugin.store.state.worktrees.find((row) => row.branch === 'feature').largestChange, null);
});

test('title and subtitle settings save, redraw panels, and load line counts only when needed', async () => {
  const dropdowns = {};
  class Setting {
    setName(name) { this.name = name; return this; }
    setDesc() { return this; }
    addText(callback) {
      callback({ setPlaceholder() { return this; }, setValue() { return this; }, onChange() { return this; },
        getValue() { return ''; }, inputEl: {} });
      return this;
    }
    addToggle(callback) { callback({ setValue() { return this; }, onChange() { return this; } }); return this; }
    addDropdown(callback) {
      const field = { addOptions(options) { this.options = options; return this; },
        setValue(value) { this.value = value; return this; }, onChange(fn) { this.change = fn; return this; } };
      dropdowns[this.name] = field;
      callback(field);
      return this;
    }
  }
  const Plugin = pluginModule({ Setting });
  const events = [];
  let saves = 0;
  let refreshes = 0;
  const plugin = { settings: { repoPath: '', mainBranch: '', showHiddenFiles: false, title: 'branch', subtitle: 'path' },
    registerDomEvent() {}, async saveData() { saves++; },
    store: { async refresh() { refreshes++; }, trigger(...args) { events.push(args); } } };
  const tab = new Plugin.SettingTab({}, plugin);
  tab.containerEl = { empty() {} };
  tab.display();
  const title = dropdowns['Worktree title'];
  const subtitle = dropdowns['Worktree subtitle'];
  assert.deepEqual(Object.keys(title.options), ['branch', 'largest', 'commit', 'folder', 'path']);
  assert.deepEqual(Object.keys(subtitle.options), ['branch', 'largest', 'commit', 'folder', 'path', 'none']);
  assert.equal(title.value, 'branch');
  assert.equal(subtitle.value, 'path');
  await subtitle.change('folder');
  await title.change('commit');
  assert.deepEqual([plugin.settings.title, plugin.settings.subtitle], ['commit', 'folder']);
  assert.equal(saves, 2);
  assert.equal(refreshes, 0, 'options without line counts need no Git query');
  assert.deepEqual(events, [['change', null], ['change', null]]);
  await title.change('largest');
  assert.equal(refreshes, 1, 'line counts load on demand');
});

async function tabSwitchFixture(t, overrides = {}) {
  const f = await liveFixture(t);
  const run = (...args) => execFileSync('git', ['-C', f.sourceWorktree, ...args], { encoding: 'utf8', stdio: 'pipe' });
  run('init', '-b', 'main'); run('add', 'Notes/note.md');
  run('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fixture');
  fs.rmSync(f.targetWorktree, { recursive: true });
  run('worktree', 'add', '-b', 'feature', f.targetWorktree);
  fs.writeFileSync(path.join(f.targetVault, 'note.md'), 'Feature note');
  const leaves = [];
  const listeners = new Map();
  const workspace = {
    activeLeaf: null, created: 0,
    iterateAllLeaves(callback) { [...leaves].forEach(callback); },
    on(name, callback) { listeners.set(name, callback); },
    trigger(name) { listeners.get(name)?.(); },
    getActiveFile() { return this.activeLeaf?.view.file || null; },
    setActiveLeaf(leaf) { assert.ok(leaves.includes(leaf)); this.activeLeaf = leaf; },
    getLeaf(mode) { assert.equal(mode, 'tab'); this.created++; return addLeaf(null); },
  };
  function addLeaf(file, extra = {}) {
    let state = file ? { type: 'markdown', state: { file, mode: 'source', eState: { scroll: 12 } }, ...extra } : { type: 'empty' };
    const changes = [];
    const leaf = {
      changes, detached: false,
      getViewState: () => structuredClone(state),
      async setViewState(next) {
        changes.push({ type: next.type, root: f.adapter.getBasePath() });
        state = structuredClone(next);
        if (next.type === 'markdown') {
          assert.ok(f.vault.getFileByPath(next.state.file));
          this.view = { file: { path: next.state.file }, getViewType: () => 'markdown',
            editor: { getValue: () => fs.readFileSync(f.adapter.getFullRealPath(next.state.file), 'utf8') },
            async save() {} };
        } else this.view = { getViewType: () => next.type };
      },
      detach() {
        this.detached = true;
        const index = leaves.indexOf(this);
        assert.notEqual(index, -1);
        leaves.splice(index, 1);
        if (workspace.activeLeaf === this) workspace.activeLeaf = leaves[0] || null;
      },
      view: file ? { file: { path: file }, getViewType: () => 'markdown',
        editor: { getValue: () => 'Unsaved text for ' + file }, async save() {} } : { getViewType: () => 'empty' },
    };
    leaves.push(leaf);
    return leaf;
  }
  const Plugin = pluginModule(overrides);
  const plugin = Object.create(Plugin.prototype);
  Object.assign(plugin, { settings: { repoPath: '', mainBranch: '' }, currentWorktreePath: f.sourceWorktree,
    updateWorktreeStatus() {}, app: { vault: f.vault, metadataCache: f.cache, workspace } });
  plugin.store = new Plugin.Store(plugin);
  await plugin.store.refresh();
  for (const name of ['layout-change', 'file-open', 'active-leaf-change']) workspace.on(name, () => plugin.rememberWorktreeTabs());
  return { ...f, plugin, workspace, leaves, addLeaf, run,
    async switchTo(branch) {
      await plugin.switchWorktree(plugin.store.state.worktrees.find(row => row.branch === branch));
    } };
}

test('manual switches carry current tabs both ways, preserve focus and view state, and close only absent files', async (t) => {
  const f = await tabSwitchFixture(t);
  const first = f.addLeaf('note.md', { pinned: true });
  const duplicate = f.addLeaf('note.md');
  const initialState = first.getViewState();
  const graph = f.addLeaf(null);
  graph.view = { getViewType: () => 'graph' };
  f.workspace.activeLeaf = first;
  await f.switchTo('feature');
  assert.equal(f.workspace.activeLeaf, first);
  assert.deepEqual(first.getViewState(), initialState);
  assert.equal(f.leaves.length, 3);
  assert.equal(f.workspace.created, 0);
  assert.equal(first.view.editor.getValue(), 'Feature note');
  assert.equal(graph.changes.length, 0);
  fs.writeFileSync(path.join(f.targetVault, 'feature-only.md'), 'Feature only');
  await f.adapter.reconcileFile('feature-only.md', 'feature-only.md');
  const absent = f.addLeaf('feature-only.md');
  f.workspace.activeLeaf = absent;
  const refs = f.run('show-ref');
  await f.switchTo('main');
  assert.equal(absent.detached, true, 'absent files close their tabs instead of leaving empty placeholders');
  assert.deepEqual(f.leaves, [first, duplicate, graph]);
  assert.deepEqual(first.getViewState(), initialState);
  assert.equal(first.view.editor.getValue(), 'Unsaved-on-Git source note');
  assert.equal(fs.readFileSync(path.join(f.targetVault, 'note.md'), 'utf8'), 'Feature note');
  assert.equal(f.run('show-ref'), refs);
  await f.switchTo('feature');
  assert.deepEqual(f.leaves, [first, duplicate, graph], 'old per-worktree layouts do not reopen a closed tab');
});

for (const detached of [false, true]) {
  test(`automatic switch restores matching tabs ${detached ? 'detached' : 'emptied'} by Obsidian before the poll`, async (t) => {
    const f = await tabSwitchFixture(t);
    await f.switchTo('feature');
    const surviving = f.addLeaf('note.md', { pinned: true });
    const state = surviving.getViewState();
    fs.writeFileSync(path.join(f.targetVault, 'feature-only.md'), 'Feature only');
    await f.adapter.reconcileFile('feature-only.md', 'feature-only.md');
    const absent = f.addLeaf('feature-only.md');
    f.workspace.activeLeaf = surviving;
    f.workspace.trigger('layout-change');
    assert.equal(f.plugin.tabSnapshot.tabs.length, 2);
    f.run('worktree', 'remove', '--force', f.targetWorktree);
    for (const leaf of [surviving, absent]) {
      if (detached) leaf.detach();
      else await leaf.setViewState({ type: 'empty' });
    }
    f.workspace.trigger('layout-change');
    assert.equal(f.plugin.tabSnapshot.tabs.length, 2, 'deletion must not overwrite the remembered tabs');
    const refs = f.run('show-ref');
    await f.plugin.store.refresh();
    assert.equal(f.adapter.getBasePath(), f.sourceVault);
    assert.equal(f.leaves.length, 1);
    assert.deepEqual(f.leaves[0].getViewState(), state);
    assert.equal(f.workspace.activeLeaf, f.leaves[0]);
    assert.equal(f.leaves[0].view.editor.getValue(), 'Unsaved-on-Git source note');
    assert.equal(f.workspace.created, detached ? 1 : 0);
    assert.equal(fs.existsSync(f.targetWorktree), false);
    assert.equal(f.run('show-ref'), refs);
    assert.equal(f.plugin.autoSwitchError, null);
  });
}

test('tabs closed by the user in a healthy worktree are not reopened on deletion', async (t) => {
  const f = await tabSwitchFixture(t);
  await f.switchTo('feature');
  const leaf = f.addLeaf('note.md');
  f.workspace.trigger('file-open');
  leaf.detach();
  f.workspace.trigger('layout-change');
  assert.equal(f.plugin.tabSnapshot.tabs.length, 0);
  f.run('worktree', 'remove', '--force', f.targetWorktree);
  await f.plugin.store.refresh();
  assert.equal(f.adapter.getBasePath(), f.sourceVault);
  assert.equal(f.leaves.length, 0);
  assert.equal(f.workspace.created, 0);
});

test('note-first cleanup retains matching tabs until the worktree deletion switch', async (t) => {
  const f = await tabSwitchFixture(t);
  await f.switchTo('feature');
  const leaf = f.addLeaf('note.md');
  f.workspace.activeLeaf = leaf;
  f.workspace.trigger('file-open');
  fs.unlinkSync(path.join(f.targetVault, 'note.md'));
  leaf.detach();
  assert.equal(fs.existsSync(path.join(f.targetWorktree, '.git')), true);
  f.workspace.trigger('layout-change');
  assert.equal(f.plugin.tabSnapshot.tabs.length, 1, 'missing notes must survive in the snapshot even before .git is removed');
  f.run('worktree', 'remove', '--force', f.targetWorktree);
  await f.plugin.store.refresh();
  assert.equal(f.leaves.length, 1);
  assert.equal(f.leaves[0].view.file.path, 'note.md');
  assert.equal(f.workspace.activeLeaf, f.leaves[0]);
  assert.equal(f.plugin.autoSwitchError, null);
});

test('tabs closed after a failed automatic switch stay closed on a later manual switch', async (t) => {
  const f = await tabSwitchFixture(t);
  await f.switchTo('feature');
  const leaf = f.addLeaf('note.md');
  f.workspace.trigger('file-open');
  f.plugin.settings.mainBranch = 'missing-branch';
  f.run('worktree', 'remove', '--force', f.targetWorktree);
  await f.plugin.store.refresh();
  assert.match(f.plugin.autoSwitchError, /No surviving worktree/);
  leaf.detach();
  f.workspace.trigger('layout-change');
  assert.equal(f.plugin.tabSnapshot.tabs.length, 0);
  await f.switchTo('main');
  assert.equal(f.adapter.getBasePath(), f.sourceVault);
  assert.equal(f.leaves.length, 0);
  assert.equal(f.workspace.created, 0);
});

test('a deleted file tab reused for a graph stays intact while its note reopens separately', async (t) => {
  const f = await tabSwitchFixture(t);
  await f.switchTo('feature');
  const leaf = f.addLeaf('note.md');
  f.workspace.activeLeaf = leaf;
  f.workspace.trigger('file-open');
  f.run('worktree', 'remove', '--force', f.targetWorktree);
  await leaf.setViewState({ type: 'graph' });
  f.workspace.trigger('layout-change');
  await f.plugin.store.refresh();
  assert.equal(f.leaves.length, 2);
  assert.equal(leaf.view.getViewType(), 'graph');
  assert.equal(f.leaves[1].view.file.path, 'note.md');
  assert.equal(f.workspace.activeLeaf, leaf);
});

for (const event of ['layout-change', 'file-open', 'active-leaf-change']) {
  test(`tabs already closed by deletion survive ${event} after an automatic switch fails`, async (t) => {
    const f = await tabSwitchFixture(t);
    await f.switchTo('feature');
    const leaf = f.addLeaf('note.md');
    const state = leaf.getViewState();
    f.workspace.activeLeaf = leaf;
    f.workspace.trigger('file-open');
    f.plugin.settings.mainBranch = 'missing-branch';
    f.run('worktree', 'remove', '--force', f.targetWorktree);
    leaf.detach();
    await f.plugin.store.refresh();
    assert.match(f.plugin.autoSwitchError, /No surviving worktree/);
    assert.equal(f.plugin.tabsClosedBeforeFailure.length, 1);
    f.workspace.trigger(event);
    assert.equal(f.plugin.tabSnapshot.tabs.length, 1, 'choosing another pane must not erase deletion-closed tabs');
    await f.switchTo('main');
    assert.equal(f.leaves.length, 1);
    assert.deepEqual(f.leaves[0].getViewState(), state);
    assert.equal(f.workspace.activeLeaf, f.leaves[0]);
    assert.equal(f.leaves[0].view.editor.getValue(), 'Unsaved-on-Git source note');
    assert.equal(f.plugin.autoSwitchError, null);
    assert.equal(f.plugin.tabsClosedBeforeFailure, null);
  });
}

// Model Obsidian TextFileView's bound autosave, saving gate and saved baseline.
// The queued callback calls the original save function, not a replaced method.
function liveMarkdownEditor(f, leaf) {
  const view = leaf.view;
  let content = fs.readFileSync(f.adapter.getFullRealPath(view.file.path), 'utf8');
  Object.assign(view, { file: f.vault.getFileByPath(view.file.path), saving: false, saveAgain: false,
    dirty: false, lastSavedData: content, data: content,
    getViewData: () => content,
    setData(next, clear) { content = next; this.data = next; this.resetHistory = clear; },
    getEphemeralState: () => ({ cursor: { line: 0, ch: 2 }, scroll: 13 }),
    setEphemeralState(state) { this.restoredEphemeral = state; },
    editor: { getValue: () => content },
    async save() {
      this.dirty = false;
      if (this.saving) { this.saveAgain = true; return; }
      if (this.lastSavedData === null || content === this.lastSavedData) return;
      const data = content;
      this.lastSavedData = data;
      this.saving = true;
      try { await f.adapter.queue(() => fs.writeFileSync(f.adapter.getFullRealPath(this.file.path), data)); }
      finally { this.saving = false; }
    },
  });
  const queuedSave = view.save.bind(view);
  return { view, queuedSave, edit(value) { content = value; view.dirty = true; } };
}

test('matching Markdown editors stay mounted while queued saves cannot copy source text into the destination', async (t) => {
  const f = await tabSwitchFixture(t);
  const leaf = f.addLeaf('note.md', { pinned: true });
  const { view, queuedSave, edit } = liveMarkdownEditor(f, leaf);
  f.workspace.activeLeaf = leaf;
  const state = leaf.getViewState();
  edit('Unsaved source edit');
  let savesDuringSwitch = 0;
  const reconcile = f.adapter.reconcileFile;
  f.adapter.reconcileFile = async function (...args) {
    if (this.getBasePath() === f.targetVault) {
      assert.equal(view.saving, true, 'autosaves are paused while paths point to the destination');
      await queuedSave();
      savesDuringSwitch++;
    }
    return reconcile.apply(this, args);
  };
  await f.switchTo('feature');
  assert.ok(savesDuringSwitch > 0);
  assert.equal(leaf.view, view, 'the exact editor instance survives');
  assert.deepEqual(leaf.changes, [], 'the leaf never closes or switches to an empty view');
  assert.deepEqual(leaf.getViewState(), state);
  assert.deepEqual(view.restoredEphemeral, { cursor: { line: 0, ch: 2 }, scroll: 13 });
  assert.equal(view.getViewData(), 'Feature note');
  assert.equal(view.resetHistory, true, 'a branch switch must clear undo history');
  assert.equal(f.workspace.activeLeaf, leaf);
  assert.equal(fs.readFileSync(path.join(f.sourceVault, 'note.md'), 'utf8'), 'Unsaved source edit');
  await queuedSave();
  assert.equal(fs.readFileSync(path.join(f.targetVault, 'note.md'), 'utf8'), 'Feature note');
  assert.equal(view.saving, false);
  assert.equal(view.saveAgain, false);
  edit('New destination edit');
  await queuedSave();
  assert.equal(fs.readFileSync(path.join(f.targetVault, 'note.md'), 'utf8'), 'New destination edit');
});

test('an open Markdown editor remains mounted after deletion while unsaved text is backed up', async (t) => {
  const f = await tabSwitchFixture(t);
  await f.switchTo('feature');
  const leaf = f.addLeaf('note.md');
  const { view, queuedSave, edit } = liveMarkdownEditor(f, leaf);
  edit('Unsaved deleted-worktree buffer');
  f.workspace.trigger('file-open');
  f.run('worktree', 'remove', '--force', f.targetWorktree);
  await f.plugin.store.refresh();
  assert.equal(leaf.view, view);
  assert.deepEqual(leaf.changes, []);
  assert.equal(view.getViewData(), 'Unsaved-on-Git source note');
  const folder = path.join(f.sourceConfig, 'worktree-recovery');
  const backup = JSON.parse(fs.readFileSync(path.join(folder, fs.readdirSync(folder)[0]), 'utf8'));
  assert.equal(backup.recovered[0].content, 'Unsaved deleted-worktree buffer');
  await queuedSave();
  assert.equal(fs.readFileSync(path.join(f.sourceVault, 'note.md'), 'utf8'), 'Unsaved-on-Git source note');
  assert.equal(fs.existsSync(f.targetWorktree), false);
});

test('a failed root switch restores the editor save baseline without unloading it', async (t) => {
  const f = await tabSwitchFixture(t);
  const leaf = f.addLeaf('note.md');
  const { view, queuedSave, edit } = liveMarkdownEditor(f, leaf);
  f.adapter.failOnce = true;
  await assert.rejects(f.switchTo('feature'), /restored the previous vault/);
  assert.equal(leaf.view, view);
  assert.deepEqual(leaf.changes, []);
  assert.equal(view.getViewData(), 'Unsaved-on-Git source note');
  assert.equal(view.lastSavedData, 'Unsaved-on-Git source note');
  assert.equal(view.saving, false);
  edit('Edit after rollback');
  await queuedSave();
  assert.equal(fs.readFileSync(path.join(f.sourceVault, 'note.md'), 'utf8'), 'Edit after rollback');
  assert.equal(fs.readFileSync(path.join(f.targetVault, 'note.md'), 'utf8'), 'Feature note');
});

test('an incompatible Markdown refresh falls back to reopening without copying source text', async (t) => {
  const f = await tabSwitchFixture(t);
  const leaf = f.addLeaf('note.md');
  const { view, queuedSave } = liveMarkdownEditor(f, leaf);
  view.setData = () => { throw new Error('unsupported editor'); };
  await f.switchTo('feature');
  assert.deepEqual(leaf.changes.map(change => change.type), ['empty', 'markdown']);
  assert.equal(leaf.view.editor.getValue(), 'Feature note');
  assert.equal(view.lastSavedData, null);
  await queuedSave();
  assert.equal(fs.readFileSync(path.join(f.targetVault, 'note.md'), 'utf8'), 'Feature note');
});

test('an in-flight editor save prevents root changes without cancelling that save', async (t) => {
  const f = await tabSwitchFixture(t);
  const first = f.addLeaf('note.md');
  const second = f.addLeaf('note.md');
  const one = liveMarkdownEditor(f, first);
  const two = liveMarkdownEditor(f, second);
  two.view.save = async () => { two.view.saving = true; };
  await assert.rejects(f.switchTo('feature'), /still being saved/);
  assert.equal(f.adapter.getBasePath(), f.sourceVault);
  assert.equal(two.view.saving, true, 'the existing save remains in control of its own flag');
  assert.equal(one.view.saving, false);
  assert.equal(one.view.lastSavedData, 'Unsaved-on-Git source note');
  assert.deepEqual(first.changes, []);
  assert.deepEqual(second.changes, []);
});

test('edits received during the rebase are backed up before the editor is replaced', async (t) => {
  const f = await tabSwitchFixture(t);
  const leaf = f.addLeaf('note.md');
  const { queuedSave, edit } = liveMarkdownEditor(f, leaf);
  const reconcile = f.adapter.reconcileFile;
  let edited = false;
  f.adapter.reconcileFile = async function (...args) {
    if (!edited && this.getBasePath() === f.targetVault) {
      edit('Text received during the switch');
      edited = true;
    }
    return reconcile.apply(this, args);
  };
  await f.switchTo('feature');
  const folder = path.join(f.sourceConfig, 'worktree-recovery');
  const backups = fs.readdirSync(folder);
  assert.equal(backups.length, 1);
  const backup = JSON.parse(fs.readFileSync(path.join(folder, backups[0]), 'utf8'));
  assert.equal(backup.sourceVault, f.sourceVault);
  assert.equal(backup.recovered[0].content, 'Text received during the switch');
  assert.deepEqual(leaf.changes.map(change => change.type), ['empty', 'markdown']);
  assert.equal(leaf.view.editor.getValue(), 'Feature note');
  await queuedSave();
  assert.equal(fs.readFileSync(path.join(f.targetVault, 'note.md'), 'utf8'), 'Feature note');
});

test('edits arriving after the source save use the unload path and are saved to the source', async (t) => {
  const f = await tabSwitchFixture(t);
  const leaf = f.addLeaf('note.md');
  const { view, edit } = liveMarkdownEditor(f, leaf);
  const queue = f.adapter.queue;
  let edited = false;
  f.adapter.queue = function (callback) {
    if (!edited && f.plugin.switching && !view.saving && this.getBasePath() === f.sourceVault) {
      edit('Late source edit');
      edited = true;
    }
    return queue.call(this, callback);
  };
  const setViewState = leaf.setViewState;
  leaf.setViewState = async function (state) {
    if (state.type === 'empty' && this.view === view) await view.save();
    return setViewState.call(this, state);
  };
  await f.switchTo('feature');
  assert.equal(edited, true);
  assert.deepEqual(leaf.changes.map(change => change.type), ['empty', 'markdown']);
  assert.equal(fs.readFileSync(path.join(f.sourceVault, 'note.md'), 'utf8'), 'Late source edit');
  assert.equal(fs.readFileSync(path.join(f.targetVault, 'note.md'), 'utf8'), 'Feature note');
});

test('a fallback-close failure cannot leave an editor mounted with disabled autosaves', async (t) => {
  const f = await tabSwitchFixture(t);
  const leaf = f.addLeaf('note.md');
  const { view } = liveMarkdownEditor(f, leaf);
  view.setData = () => { throw new Error('unsupported refresh'); };
  const setViewState = leaf.setViewState;
  let failures = 0;
  leaf.setViewState = async function (state) {
    if (state.type === 'empty' && failures++ === 0) throw new Error('first close failed');
    return setViewState.call(this, state);
  };
  await assert.rejects(f.switchTo('feature'), /first close failed/);
  assert.equal(f.adapter.getBasePath(), f.targetVault);
  assert.equal(leaf.view.getViewType(), 'empty');
  assert.equal(view.saving, false);
  assert.equal(view.lastSavedData, null);
  assert.equal(f.plugin.switching, false);
});

test('a failed late-edit backup keeps the buffer visible and surfaces paused autosaves', async (t) => {
  const f = await tabSwitchFixture(t, { fs: { ...fs, promises: { ...fs.promises,
    async writeFile() { throw new Error('backup disk full'); } } } });
  const leaf = f.addLeaf('note.md');
  const { view, edit } = liveMarkdownEditor(f, leaf);
  const reconcile = f.adapter.reconcileFile;
  f.adapter.reconcileFile = async function (...args) {
    if (this.getBasePath() === f.targetVault) edit('Keep this unsaved buffer');
    return reconcile.apply(this, args);
  };
  await assert.rejects(f.switchTo('feature'), /could not be backed up or closed safely/);
  assert.equal(leaf.view, view);
  assert.equal(view.getViewData(), 'Keep this unsaved buffer');
  assert.equal(view.saving, true);
  assert.equal(view.lastSavedData, null);
  assert.equal(f.plugin.switching, false);
  assert.deepEqual(leaf.changes, []);
  assert.equal(fs.readFileSync(path.join(f.targetVault, 'note.md'), 'utf8'), 'Feature note');
});

test('edits received while the deleted-source backup is written are preserved separately', async (t) => {
  let editBuffer;
  let writes = 0;
  const f = await tabSwitchFixture(t, { fs: { ...fs, promises: { ...fs.promises,
    async writeFile(...args) {
      if (++writes === 1) editBuffer('Late deleted-source text');
      return fs.promises.writeFile(...args);
    } } } });
  await f.switchTo('feature');
  const leaf = f.addLeaf('note.md');
  const { edit } = liveMarkdownEditor(f, leaf);
  editBuffer = edit;
  edit('Initial deleted-source text');
  f.run('worktree', 'remove', '--force', f.targetWorktree);
  await f.plugin.store.refresh();
  const folder = path.join(f.sourceConfig, 'worktree-recovery');
  const backups = fs.readdirSync(folder).map(file => JSON.parse(fs.readFileSync(path.join(folder, file), 'utf8')));
  assert.equal(backups.length, 2);
  assert.deepEqual(backups.map(backup => backup.recovered[0].content).sort(),
    ['Initial deleted-source text', 'Late deleted-source text']);
  assert.equal(leaf.view.editor.getValue(), 'Unsaved-on-Git source note');
  assert.equal(fs.existsSync(f.targetWorktree), false);
});

test('cleanup backs up late edits in an editor not reached after an earlier refresh fails', async (t) => {
  const f = await tabSwitchFixture(t);
  const first = f.addLeaf('note.md');
  const second = f.addLeaf('note.md');
  const one = liveMarkdownEditor(f, first);
  const two = liveMarkdownEditor(f, second);
  one.view.setData = () => { throw new Error('unsupported first editor'); };
  const firstSetState = first.setViewState;
  let closeAttempts = 0;
  first.setViewState = async function (state) {
    if (state.type === 'empty' && closeAttempts++ === 0) throw new Error('first close failed');
    return firstSetState.call(this, state);
  };
  const reconcile = f.adapter.reconcileFile;
  f.adapter.reconcileFile = async function (...args) {
    if (this.getBasePath() === f.targetVault) two.edit('Late edit in the unreached editor');
    return reconcile.apply(this, args);
  };
  await assert.rejects(f.switchTo('feature'), /first close failed/);
  const folder = path.join(f.sourceConfig, 'worktree-recovery');
  const backups = fs.readdirSync(folder).map(file => JSON.parse(fs.readFileSync(path.join(folder, file), 'utf8')));
  assert.ok(backups.some(backup => backup.recovered[0].content === 'Late edit in the unreached editor'));
  assert.equal(second.view.getViewType(), 'empty');
  assert.equal(two.view.saving, false);
  assert.equal(fs.readFileSync(path.join(f.targetVault, 'note.md'), 'utf8'), 'Feature note');
});

test('rollback reschedules autosave when an edit arrived while saving was paused', async (t) => {
  const f = await tabSwitchFixture(t);
  const leaf = f.addLeaf('note.md');
  const { view, queuedSave, edit } = liveMarkdownEditor(f, leaf);
  let requestedSaves = 0;
  view.requestSave = () => { requestedSaves++; view.dirty = true; };
  const reconcile = f.adapter.reconcileFile;
  f.adapter.reconcileFile = async function (...args) {
    if (this.getBasePath() === f.targetVault) {
      edit('Edit during a failed switch');
      await queuedSave();
    }
    return reconcile.apply(this, args);
  };
  f.adapter.failOnce = true;
  await assert.rejects(f.switchTo('feature'), /restored the previous vault/);
  assert.equal(leaf.view, view);
  assert.equal(view.getViewData(), 'Edit during a failed switch');
  assert.equal(view.saving, false);
  assert.equal(requestedSaves, 1);
  await queuedSave();
  assert.equal(fs.readFileSync(path.join(f.sourceVault, 'note.md'), 'utf8'), 'Edit during a failed switch');
  assert.equal(fs.readFileSync(path.join(f.targetVault, 'note.md'), 'utf8'), 'Feature note');
});

test('editor highlights read the merge-base note once, through a symlinked vault', async (t) => {
  const f = fixture(t);
  const run = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=Test',
    '-c', 'user.email=test@example.invalid', ...args], { encoding: 'utf8', stdio: 'pipe' });
  fs.writeFileSync(path.join(f.sourceVault, 'note.md'), '\uFEFFbase text\n');
  run(f.sourceWorktree, 'init', '-b', 'main');
  run(f.sourceWorktree, 'add', 'Notes/note.md');
  run(f.sourceWorktree, 'commit', '-m', 'base');
  fs.rmSync(f.targetWorktree, { recursive: true });
  run(f.sourceWorktree, 'worktree', 'add', '-b', 'feature', f.targetWorktree);
  fs.writeFileSync(path.join(f.targetWorktree, 'Notes', 'note.md'), 'branch text\n');
  run(f.targetWorktree, 'commit', '-am', 'edit');
  run(f.sourceWorktree, 'commit', '--allow-empty', '-m', 'main moves on');
  const link = path.join(f.dir, 'linked-vault');
  fs.symlinkSync(path.join(f.targetWorktree, 'Notes'), link);

  const calls = [];
  const { promisify } = require('node:util');
  const realExec = promisify(require('node:child_process').execFile);
  function execFile() {}
  execFile[promisify.custom] = (command, args, options) => {
    calls.push(args[1]);
    // Only the editor's base lookups stay offline; the change list may fetch as before.
    assert.equal(options.env?.GIT_NO_LAZY_FETCH, ['ls-tree', 'cat-file'].includes(args[1]) ? '1' : undefined);
    return realExec(command, args, options);
  };
  const Plugin = pluginModule({ child_process: { execFile } });
  const plugin = Object.create(Plugin.prototype);
  Object.assign(plugin, {
    settings: { repoPath: f.sourceWorktree, editorDiff: 'gutter' },
    app: { vault: { adapter: { getBasePath: () => link } } },
    currentWorktreePath: fs.realpathSync(f.targetWorktree),
    diffTexts: new Map(), diffBlobIds: new Map(),
    updateWorktreeStatus() {}, async autoSwitchDeletedWorktree() {},
  });
  plugin.store = new Plugin.Store(plugin);
  await plugin.store.refresh({ details: false });
  calls.length = 0;

  const base = await plugin.editorDiffBase('note.md');
  assert.equal(base.text, 'base text\n', 'merge-base text without the byte order mark');
  assert.equal(base.label, 'main');
  assert.equal(base.mode, 'gutter');
  assert.deepEqual(calls, ['merge-base', 'ls-tree', 'cat-file']);
  const missing = await plugin.editorDiffBase('new.md');
  assert.equal(missing.text, '', 'a note absent from the base compares with empty text');
  calls.length = 0;
  assert.deepEqual(await plugin.editorDiffBase('note.md'), base);
  assert.equal((await plugin.editorDiffBase('new.md')).key, missing.key);
  assert.deepEqual(calls, [], 'repeat lookups reuse cached blob ids and text');
  assert.equal(await plugin.editorDiffBase('note.md', base), base, 'an unchanged editor keeps its base');
});
