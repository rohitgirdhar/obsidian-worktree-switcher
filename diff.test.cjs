'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { diffSequences, diffHunks, diffWords, lineHighlights, highlightHunks, blockMarks, splitLines } = require('./main.js');

// Checks that regions turn `a` into `b` and that the elements between them match.
function assertRegionsRebuild(a, b, regions) {
  let ai = 0;
  let bi = 0;
  for (const [aFrom, aTo, bFrom, bTo] of regions) {
    assert.ok(aFrom >= ai && bFrom >= bi && aFrom - ai === bFrom - bi, 'unchanged gaps must have equal length');
    assert.deepEqual(a.slice(ai, aFrom), b.slice(bi, bFrom));
    assert.ok(aTo > aFrom || bTo > bFrom, 'regions must not be empty');
    ai = aTo;
    bi = bTo;
  }
  assert.deepEqual(a.slice(ai), b.slice(bi));
}

function lcsLength(a, b) {
  const rows = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      rows[i][j] = a[i] === b[j] ? rows[i + 1][j + 1] + 1 : Math.max(rows[i + 1][j], rows[i][j + 1]);
    }
  }
  return rows[0][0];
}

test('sequence diffs rebuild the new sequence with the fewest edits', () => {
  let seed = 7;
  const random = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 2 ** 32;
  for (let run = 0; run < 2000; run++) {
    const a = Array.from({ length: Math.floor(random() * 14) }, () => Math.floor(random() * 4));
    const b = Array.from({ length: Math.floor(random() * 14) }, () => Math.floor(random() * 4));
    const regions = diffSequences(a, b);
    assertRegionsRebuild(a, b, regions);
    const edits = regions.reduce((sum, [aFrom, aTo, bFrom, bTo]) => sum + (aTo - aFrom) + (bTo - bFrom), 0);
    assert.equal(edits, a.length + b.length - 2 * lcsLength(a, b), `not minimal for ${a} -> ${b}`);
  }
});

test('sequence diffs past the edit limit report one rewritten region', () => {
  const a = Array.from({ length: 50 }, (_, i) => i);
  const b = Array.from({ length: 50 }, (_, i) => i + 100);
  assert.deepEqual(diffSequences(a, b, 10), [[0, 50, 0, 50]]);
  assert.deepEqual(diffSequences([1, ...a, 2], [1, ...b, 2], 10), [[1, 51, 1, 51]]);
});

test('line hunks classify added, removed and edited lines by their new position', () => {
  const base = 'title\n\nkeep one\nold line\nkeep two\ndrop me\nend\n';
  const text = 'title\n\nkeep one\nnew line\nkeep two\nend\nadded\n';
  assert.deepEqual(diffHunks(base, text), [
    { kind: 'mod', from: 3, to: 4, oldFrom: 3, oldLines: ['old line'] },
    { kind: 'del', from: 5, to: 5, oldFrom: 5, oldLines: ['drop me'] },
    { kind: 'add', from: 6, to: 7, oldFrom: 7, oldLines: [] },
  ]);
  assert.deepEqual(diffHunks('same\r\ntext\r\n', 'same\ntext\n'), [], 'line endings do not count as changes');
  // A note missing from the base compares with empty text: every line is new.
  assert.deepEqual(diffHunks('', 'new note\n'), [{ kind: 'add', from: 0, to: 1, oldFrom: 0, oldLines: [] }]);
  assert.deepEqual(diffHunks('', 'title\n\nbody'), [{ kind: 'add', from: 0, to: 3, oldFrom: 0, oldLines: [] }]);
  assert.deepEqual(diffHunks('a\nb\n', ''), [{ kind: 'del', from: 0, to: 0, oldFrom: 0, oldLines: ['a', 'b'] }]);
  // Removals on both sides of a surviving line stay separate.
  assert.deepEqual(diffHunks('one\ntwo\nthree', 'two').map(h => [h.kind, h.from, h.oldLines]),
    [['del', 0, ['one']], ['del', 1, ['three']]]);
});

test('word diffs mark whole words and join changes split only by spaces', () => {
  const before = 'Works with classifier-free guidance on future rewards.';
  const after = 'Works with guidance on future rewards, without retraining.';
  const { removed, added } = diffWords(before, after);
  assert.deepEqual(removed.map(([a, b]) => before.slice(a, b)), ['classifier-free']);
  assert.deepEqual(added.map(([a, b]) => after.slice(a, b)), [', without retraining']);
  const joined = diffWords('a b c', 'a x y c');
  assert.deepEqual(joined.added.map(([a, b]) => 'a x y c'.slice(a, b)), ['x y']);
  const spacing = diffWords('same words', 'same  words');
  assert.deepEqual([spacing.removed, spacing.added], [[], []]);
  // Combining marks stay inside their word.
  const hindi = diffWords('नमस्ते दुनिया', 'नमस्ते दोस्त');
  assert.deepEqual(hindi.added.map(([a, b]) => 'नमस्ते दोस्त'.slice(a, b)), ['दोस्त']);
});

test('mostly new lines are marked whole while lightly edited lines keep word marks', () => {
  const lines = ['Works with guidance, without retraining.', 'Sampling cost grows.', ''];
  const text = lines.join('\n');
  const added = [[text.indexOf(', without'), text.indexOf('.')], [lines[0].length + 1, lines[0].length + 1 + lines[1].length]];
  assert.deepEqual(lineHighlights(lines, added), [
    { kind: 'edited', words: [[19, 39]] },
    { kind: 'new', words: [] },
    { kind: 'blank', words: [] },
  ]);
});

// Marks as short strings: bar, notches and how many changes a hover shows.
function marksFor(before, after, blocks) {
  const lines = splitLines(after);
  const hunks = diffHunks(before, after);
  return blockMarks(blocks.map(([from, to]) => ({ from, to })), hunks, highlightHunks(hunks, lines), lines)
    .map(({ bar, above, below, hunks: shown }) =>
      [bar, above && 'above', below && 'below', shown.length || null].filter(Boolean).join(' '));
}

test('rendered blocks are new when all their text is, and edited when only part is', () => {
  const before = 'Intro stays.\n\n- one item here\n- two items here\n';
  const after = 'Intro stays.\n\n- one item here\n- two items there\n- three\n\nNew paragraph\nof two lines\n';
  assert.deepEqual(marksFor(before, after, [[0, 1], [2, 3], [3, 4], [4, 5], [6, 8]]), ['', '', 'mod 1', 'add 1', 'add 1']);
  // A line added inside a paragraph edits the paragraph.
  assert.deepEqual(marksFor('a b c\nd e f\n', 'a b c\nnew line\nd e f\n', [[0, 3]]), ['mod 1']);
});

test('removed text marks the rendered block after it, or the last one', () => {
  const before = 'One.\n\nGone.\n\nTwo.\n\nTail.\n';
  assert.deepEqual(marksFor(before, 'One.\n\nTwo.\n', [[0, 1], [2, 3]]), ['', 'above below 2']);
  // Lines removed from inside a paragraph edit it.
  assert.deepEqual(marksFor('a\nb\nc\n\nd\n', 'a\nc\n\nd\n', [[0, 2], [3, 4]]), ['mod 1', '']);
  assert.deepEqual(marksFor('a\n', '', []), [], 'an emptied note renders nothing to mark');
});

test('changes that render nothing are left out, and bad block lines are rejected', () => {
  // Line 2 is a comment, which has no rendered block.
  assert.deepEqual(marksFor('a\n\nb\n', 'a\n\n%% note %%\n\nb\n', [[0, 1], [4, 5]]), ['', '']);
  // Neither does a table's alignment row, but a row removed with it still shows.
  const rows = [[0, 1], [2, 3]];
  assert.deepEqual(marksFor('|a|\n|-|\n|1|\n', '|a|\n|:-|\n|1|\n', rows), ['', '']);
  assert.deepEqual(marksFor('|a|\n|-|\n|gone|\n|1|\n', '|a|\n|:-|\n|1|\n', rows), ['', 'above 1']);
  assert.deepEqual(marksFor('a\n\n---\n\nb\n', 'a\n\nb\n', rows), ['', 'above 1'], 'a removed rule is not an alignment row');
  assert.throws(() => marksFor('a\n', 'a\nb\n', [[0, 2], [1, 2]]), /ordered, separate/);
  assert.throws(() => marksFor('a\n', 'a\n', [[0, 2]]), /inside the note/);
});
