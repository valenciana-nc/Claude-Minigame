// Headless ANSI toolkit tests. Run: npm test
import assert from 'node:assert/strict';
import { altScreenOff, altScreenOn, diffRows, setTitle, syncFrame } from '../src/ansi.js';

let passed = 0;
function test(name, fn) {
  fn();
  console.log('  ok - ' + name);
  passed++;
}

test('diffRows returns an empty string for an unchanged frame', () => {
  const rows = ['line one', 'line two'];
  assert.equal(diffRows(rows, rows), '');
  assert.equal(diffRows([], []), '');
});

test('diffRows emits only the changed rows, each cursor-positioned', () => {
  // The expected values are literal cursor-move sequences, not built from
  // the module's own constants — comparing against its own export would
  // pass even if the sequence were wrong.
  const cases = [
    [['a', 'b', 'c'], ['a', 'B', 'c'], '\x1b[2;1HB'],
    [['a', 'b', 'c'], ['A', 'b', 'C'], '\x1b[1;1HA\x1b[3;1HC'],
    [[], ['one', 'two'], '\x1b[1;1Hone\x1b[2;1Htwo'],
    [['same'], ['same'], ''],
    [['aaa', 'bbb', 'ccc'], ['zzz', 'yyy', 'xxx'], '\x1b[1;1Hzzz\x1b[2;1Hyyy\x1b[3;1Hxxx'],
  ];
  for (const [prev, next, expected] of cases) {
    assert.equal(diffRows(prev, next), expected,
      `diffRows must emit only the changed rows for ${JSON.stringify(prev)} -> ${JSON.stringify(next)}`);
  }
  assert.equal(diffRows(null, ['one', 'two']), '\x1b[1;1Hone\x1b[2;1Htwo',
    'a null previous frame must emit every row');
});

test('diffRows emits every row for the first frame', () => {
  assert.equal(diffRows([], ['one', 'two']), '\x1b[1;1Hone\x1b[2;1Htwo', 'the first frame must always be emitted');
  assert.equal(diffRows(null, ['one', 'two']), '\x1b[1;1Hone\x1b[2;1Htwo', 'a null previous frame is also a first frame');
});

test('diffRows outputs reconstruct the frame when replayed onto a screen', () => {
  const frames = [
    ['aaa', 'bbb', 'ccc'],
    ['aaa', 'bXb', 'ccc'],
    ['a\x1b[31mY\x1b[0ma', 'bXb', 'ccc'],
    ['a\x1b[31mY\x1b[0ma', 'bXb', 'ccc'], // identical: emits nothing
    ['zzz', 'yyy', 'xxx'],
  ];
  const screen = ['', '', ''];
  let prev = null;
  for (const frame of frames) {
    const out = diffRows(prev, frame);
    for (const chunk of out.split(/(?=\x1b\[\d+;1H)/).filter(Boolean)) {
      const m = chunk.match(/^\x1b\[(\d+);1H([\s\S]*)$/);
      assert.ok(m, 'every diff chunk starts with a cursor move: ' + JSON.stringify(chunk));
      screen[Number(m[1]) - 1] = m[2];
    }
    assert.deepEqual(screen, frame);
    prev = frame;
  }
});

test('syncFrame wraps a frame in DEC 2026 markers; empty stays empty', () => {
  // Expected values are literal, not built from the module's own constants
  // — same rule as the diffRows test above.
  assert.equal(syncFrame('abc'), '\x1b[?2026habc\x1b[?2026l');
  assert.equal(syncFrame(''), '', 'a diffed-out frame must emit no bare markers');
});

test('syncFrame pairs with diffRows: unchanged frames emit nothing', () => {
  assert.equal(syncFrame(diffRows(['same'], ['same'])), '');
  assert.equal(syncFrame(diffRows(['old'], ['new'])), '\x1b[?2026h\x1b[1;1Hnew\x1b[?2026l');
});

test('setTitle wraps the title and strips control characters', () => {
  // a control character in the title could inject terminal sequences;
  // setTitle strips them. The expected value is literal, not built from
  // the module's own constants — same rule as the diffRows test.
  assert.equal(setTitle('Claude Runner'), '\x1b]0;Claude Runner\x07');
  assert.equal(setTitle('a\x1bb\x7fc'), '\x1b]0;abc\x07', 'ESC and DEL must be stripped');
  assert.equal(setTitle('a\nb'), '\x1b]0;ab\x07', 'newlines must be stripped');
});

test('alt screen entry enables focus reporting + kitty keys; exit undoes both first', () => {
  // DEC 1004 focus events let the CLI auto-pause on alt-tab, the kitty
  // keyboard push (CSI >1u) makes ESC/Ctrl chords unambiguous, and DEC
  // 2004 bracketed paste keeps pasted text from acting as keystrokes.
  // All resets must come before leaving the alt screen, or the shell
  // inherits modes it never asked for. Literal expectations, same rule
  // as the diffRows test above.
  assert.equal(altScreenOn, '\x1b[?1049h\x1b[?1004h\x1b[?2004h\x1b[>1u\x1b[?25l\x1b[2J\x1b[H');
  assert.equal(altScreenOff, '\x1b[<u\x1b[?2004l\x1b[?1004l\x1b[?1049l\x1b[?25h');
});

console.log(`\n${passed} tests passed 🎨`);
