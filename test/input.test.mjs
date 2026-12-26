// Headless tests for src/input.js (ESC / arrow-key disambiguation). Run: npm test
import assert from 'node:assert/strict';
import { createKeyHandler } from '../src/input.js';

let passed = 0;
function test(name, fn) {
  fn();
  console.log('  ok - ' + name);
  passed++;
}

// Fake timers so the suite never waits on real time.
function harness() {
  const actions = [];
  const timers = new Map();
  let nextId = 1;
  const h = createKeyHandler({
    onAction: (a) => actions.push(a),
    setTimeoutFn: (fn) => { const id = nextId++; timers.set(id, fn); return id; },
    clearTimeoutFn: (id) => { timers.delete(id); },
  });
  return {
    h,
    actions,
    pendingTimers: () => timers.size,
    fireTimers: () => { for (const fn of [...timers.values()]) fn(); timers.clear(); },
  };
}

test('a handler with no onAction never crashes', () => {
  // Every other option had a default, but onAction did not: a bare
  // createKeyHandler() threw TypeError on the first mapped key — even
  // asynchronously, when a buffered ESC's timer fired.
  const timers = new Map();
  let nextId = 1;
  const h = createKeyHandler({
    setTimeoutFn: (fn) => { const id = nextId++; timers.set(id, fn); return id; },
    clearTimeoutFn: (id) => { timers.delete(id); },
  });
  assert.doesNotThrow(() => {
    h.data(' ');
    h.data('\x1b[A');
    h.data('\x1b');
    for (const fn of [...timers.values()]) fn();
    timers.clear();
    h.data('q');
  }, 'keys without a listener must be dropped silently, not throw');
});

test('plain keys map to actions', () => {
  const t = harness();
  t.h.data(' '); t.h.data('w'); t.h.data('s'); t.h.data('S');
  t.h.data('p'); t.h.data('r'); t.h.data('q');
  assert.deepEqual(t.actions, ['jump', 'jump', 'duck', 'duck', 'pause', 'restart', 'quit']);
});

test('uppercase keys map to the same actions', () => {
  // handle() accepts W/Q/P/R, but only lowercase w/s and uppercase S
  // were exercised — an uppercase-only player could silently lose keys.
  const t = harness();
  t.h.data('W'); t.h.data('Q'); t.h.data('P'); t.h.data('R');
  assert.deepEqual(t.actions, ['jump', 'quit', 'pause', 'restart']);
});

test('Ctrl+Z suspends instead of being swallowed', () => {
  // Raw mode turns off ISIG, so the terminal driver never sends SIGTSTP
  // for Ctrl+Z — the byte just arrives, and the old code ignored it, so
  // the game could not be suspended at all.
  const t = harness();
  t.h.data('\x1a');
  assert.deepEqual(t.actions, ['suspend']);
});

test('ctrl+C quits', () => {
  const t = harness();
  t.h.data('\x03');
  assert.deepEqual(t.actions, ['quit']);
});

test('ctrl+D quits', () => {
  // Raw mode turns ISIG off, so Ctrl+D arrives as the 0x04 byte rather
  // than EOF; it used to be ignored, leaving no keyboard way out of a
  // game whose stdin had closed.
  const t = harness();
  t.h.data('\x04');
  assert.deepEqual(t.actions, ['quit']);
});

test('a whole arrow-key sequence in one chunk just works', () => {
  const t = harness();
  t.h.data('\x1b[A');
  t.h.data('\x1b[B');
  assert.deepEqual(t.actions, ['jump', 'duck']);
  assert.equal(t.pendingTimers(), 0, 'no ESC buffering needed for whole sequences');
});

test('a lone ESC quits once the window elapses', () => {
  const t = harness();
  t.h.data('\x1b');
  assert.deepEqual(t.actions, [], 'must not quit immediately — it may be a split sequence');
  assert.equal(t.pendingTimers(), 1);
  t.fireTimers();
  assert.deepEqual(t.actions, ['quit']);
});

test('a split arrow-key sequence jumps instead of quitting', () => {
  const t = harness();
  t.h.data('\x1b');   // first fragment — buffered, no action yet
  t.h.data('[A');     // second fragment — recombined into '\x1b[A'
  assert.deepEqual(t.actions, ['jump'], 'split ↑ must jump, not quit');
  t.fireTimers();     // the buffered timer was cancelled — nothing more may fire
  assert.deepEqual(t.actions, ['jump']);
});

test('a split ↓ sequence ducks instead of quitting', () => {
  const t = harness();
  t.h.data('\x1b');
  t.h.data('[B');
  assert.deepEqual(t.actions, ['duck']);
});

test('a sequence split into three chunks still jumps', () => {
  const t = harness();
  t.h.data('\x1b'); // fragment 1
  t.h.data('[');    // fragment 2 — a bare CSI prefix, not a dead sequence
  t.h.data('A');    // fragment 3 — completes '\x1b[A'
  assert.deepEqual(t.actions, ['jump'], 'ESC + [ + A must jump, not drop the key');
  assert.equal(t.pendingTimers(), 0);
});

test('a sequence split into three chunks still ducks', () => {
  const t = harness();
  t.h.data('\x1b'); t.h.data('['); t.h.data('B');
  assert.deepEqual(t.actions, ['duck']);
});

test('a parameterized CSI split across chunks never quits', () => {
  const t = harness();
  t.h.data('\x1b'); t.h.data('[1;5'); t.h.data('A'); // e.g. shift+↑, not a game key
  assert.deepEqual(t.actions, [], 'an incomplete CSI must not become a quit');
  t.fireTimers();
  assert.deepEqual(t.actions, []);
});

test('an ESC followed by a whole sequence jumps instead of swallowing it', () => {
  const t = harness();
  t.h.data('\x1b');
  t.h.data('\x1b[A');
  assert.deepEqual(t.actions, ['jump']);
});

test('a partial CSI arriving as its own chunk still jumps', () => {
  // The terminal can split an arrow key as '\x1b[' + 'A' — the first chunk
  // is only a CSI prefix, not a complete key, so it must be buffered and
  // recombined, not dropped as an unknown sequence.
  const t = harness();
  t.h.data('\x1b[');
  assert.deepEqual(t.actions, [], 'a bare CSI prefix must not act yet');
  t.h.data('A');
  assert.deepEqual(t.actions, ['jump'], 'CSI prefix + final byte must jump');
  assert.equal(t.pendingTimers(), 0);
});

test('a partial CSI after a buffered ESC still jumps', () => {
  // ESC, then a fresh partial CSI, then the final byte: the middle chunk
  // used to be handled (and dropped) immediately, losing the arrow press.
  const t = harness();
  t.h.data('\x1b');
  t.h.data('\x1b[');
  t.h.data('A');
  assert.deepEqual(t.actions, ['jump']);
  assert.equal(t.pendingTimers(), 0);
});

test('a partial parameterized CSI arriving fresh never quits', () => {
  const t = harness();
  t.h.data('\x1b[1;5'); // e.g. ctrl+↑ split before its final byte
  t.h.data('A');
  assert.deepEqual(t.actions, [], 'an incomplete CSI must not become a quit');
  t.fireTimers();
  assert.deepEqual(t.actions, []);
});

test('cancel() drops a buffered ESC', () => {
  const t = harness();
  t.h.data('\x1b');
  t.h.cancel();
  t.fireTimers();
  assert.deepEqual(t.actions, [], 'cancelled ESC must never quit');
});

test('cancel() also drops an in-progress paste', () => {
  // cancel() is the suspend/quit reset: it dropped a buffered ESC but
  // left the bracketed-paste state set, so a handler cancelled
  // mid-paste kept swallowing every key after resume until the paste
  // terminator or the swallow cap — the same wedged input the cap
  // exists to prevent, re-entered through the reset path.
  const t = harness();
  t.h.data('\x1b[200~pasted q');
  t.h.cancel();
  t.h.data('q');
  assert.deepEqual(t.actions, ['quit'], 'keys must count again after cancel, paste or not');
});

test('a double ESC quits exactly once', () => {
  // Two quick ESC presses re-buffer instead of quitting twice: the
  // second ESC replaces the pending one, and the timer fires once.
  const t = harness();
  t.h.data('\x1b');
  t.h.data('\x1b');
  assert.deepEqual(t.actions, [], 'the second ESC must re-buffer, not quit yet');
  t.fireTimers();
  assert.deepEqual(t.actions, ['quit'], 'the buffered ESC must quit exactly once');
});

test('a buffered ESC followed by a plain key still quits instead of swallowing both', () => {
  // ESC, then SPACE inside the window: the ESC was a quit press, not the
  // head of a sequence — the old code glued them into one unknown "key"
  // ('\x1b ') and dropped both, so the quit silently never happened.
  const t = harness();
  t.h.data('\x1b');
  t.h.data(' ');
  assert.deepEqual(t.actions, ['quit', 'jump'], 'the buffered ESC must quit, then the key still lands');
});

test('a buffered ESC followed by Q quits (once via the ESC, once via Q)', () => {
  const t = harness();
  t.h.data('\x1b');
  t.h.data('q');
  assert.equal(t.actions[0], 'quit', 'the buffered ESC must fire the quit');
});

test('a buffered ESC followed by O does not quit — it may open an SS3 sequence', () => {
  const t = harness();
  t.h.data('\x1b');
  t.h.data('O');
  t.fireTimers();
  assert.deepEqual(t.actions, [], 'ESC + O must not become a quit');
});

test('several keys coalesced into one chunk all land', () => {
  // Under load a terminal can deliver two quick presses in a single `data`
  // chunk; the old code handled the whole chunk as one key, so '  ' (two
  // spaces, e.g. key-repeat while holding jump) produced no action at all.
  const t = harness();
  t.h.data('  ');
  assert.deepEqual(t.actions, ['jump', 'jump'], 'two spaces in one chunk must jump twice');
  t.h.data('pq');
  assert.deepEqual(t.actions, ['jump', 'jump', 'pause', 'quit'], 'P then Q in one chunk must pause, then quit');
});

test('an arrow key plus the next press in one chunk both land', () => {
  const t = harness();
  t.h.data('\x1b[A ');
  assert.deepEqual(t.actions, ['jump', 'jump'], '↑ + SPACE in one chunk must jump twice');
  t.h.data(' \x1b[B');
  assert.deepEqual(t.actions, ['jump', 'jump', 'jump', 'duck'], 'SPACE + ↓ in one chunk must jump, then duck');
});

test('a trailing ESC in a coalesced chunk still quits', () => {
  // SPACE then ESC in one chunk: the space jumps, the ESC buffers and
  // quits once its window elapses — the old code dropped the whole chunk,
  // losing the jump and cancelling the quit.
  const t = harness();
  t.h.data(' \x1b');
  assert.deepEqual(t.actions, ['jump'], 'the SPACE must jump before the ESC is even resolved');
  t.fireTimers();
  assert.deepEqual(t.actions, ['jump', 'quit'], 'the trailing ESC must still quit');
});

test('a split sequence plus a trailing key in the next chunk both land', () => {
  const t = harness();
  t.h.data('\x1b');
  t.h.data('[A ');
  assert.deepEqual(t.actions, ['jump', 'jump'], 'the completed ↑ and the trailing SPACE must both jump');
});

test('SS3 arrow keys jump and duck', () => {
  // Terminals in application cursor-key mode (and some multiplexers) send
  // arrows as ESC O A / ESC O B instead of the CSI form; the old code
  // dropped them outright, so ↑/↓ did nothing there.
  const t = harness();
  t.h.data('\x1bOA');
  t.h.data('\x1bOB');
  assert.deepEqual(t.actions, ['jump', 'duck'], 'SS3 ↑/↓ must act like CSI ↑/↓');
  assert.equal(t.pendingTimers(), 0, 'a whole SS3 sequence needs no buffering');
});

test('an SS3 arrow split across chunks still acts', () => {
  const t = harness();
  t.h.data('\x1b');
  t.h.data('OA');
  assert.deepEqual(t.actions, ['jump'], 'ESC + OA must jump, not quit');
  t.h.data('\x1bO');
  t.h.data('B');
  assert.deepEqual(t.actions, ['jump', 'duck'], 'ESC O + B must duck');
  t.fireTimers();
  assert.deepEqual(t.actions, ['jump', 'duck'], 'no buffered ESC may fire after an SS3 key');
});

test('an SS3 arrow plus the next press in one chunk both land', () => {
  const t = harness();
  t.h.data('\x1bOA ');
  assert.deepEqual(t.actions, ['jump', 'jump'], 'SS3 ↑ + SPACE in one chunk must jump twice');
});

test('a broken SS3 sequence drops the prefix and re-feeds the key', () => {
  // ESC O only completes with a final byte (0x40-0x7e). Anything else
  // breaks the sequence: the prefix is dropped and the character is fed
  // again as fresh input, so the press that followed a stray ESC O is
  // never swallowed by it. This was the one input.js branch no test hit.
  const t = harness();
  t.h.data('\x1bO '); // space is not a final byte: jump, not silence
  assert.deepEqual(t.actions, ['jump'], 'SPACE after a broken SS3 must still jump');
  t.h.data('\x1bO\x03'); // Ctrl+C likewise must still quit
  assert.deepEqual(t.actions, ['jump', 'quit'], 'Ctrl+C after a broken SS3 must still quit');
  // A fresh ESC after the prefix starts over as a lone ESC: buffered,
  // then quit once the window elapses — not dropped with the prefix.
  const u = harness();
  u.h.data('\x1bO\x1b');
  assert.deepEqual(u.actions, [], 'the re-fed ESC must buffer, not fire at once');
  u.fireTimers();
  assert.deepEqual(u.actions, ['quit'], 'the re-fed ESC must quit on timeout');
  // And a partial SS3 that never completes is dropped on timeout, never
  // treated as a lone-ESC quit (same rule as a partial CSI).
  const v = harness();
  v.h.data('\x1bO');
  v.fireTimers();
  assert.deepEqual(v.actions, [], 'a dangling ESC O must not quit the game');
});

test('a whole parameterized CSI in one chunk is ignored, not a quit', () => {
  // The split form was pinned, but the common case — ctrl+↑ arriving
  // whole as '\x1b[1;5A' — takes the same path with no test on it.
  const t = harness();
  t.h.data('\x1b[1;5A');
  t.h.data('\x1b[1;5B');
  assert.deepEqual(t.actions, [], 'ctrl+arrows are not game keys');
  t.fireTimers();
  assert.deepEqual(t.actions, [], 'no buffered ESC may fire after a complete CSI');
  assert.equal(t.pendingTimers(), 0);
});

test('a CSI with an intermediate byte is ignored, not a keypress', () => {
  // '\x1b[1 q' (DECSCUSR cursor style) and '\x1b[?25l' (hide cursor)
  // are real sequences a terminal can send; the space is an
  // intermediate byte (0x20–0x2f), so the whole sequence is one unknown
  // key — the embedded space must never fire a jump, and the ESC must
  // never become a quit. The intermediate-byte branch of feed() was the
  // only one with no test on it.
  const t = harness();
  t.h.data('\x1b[1 q');
  t.h.data('\x1b[?25l');
  assert.deepEqual(t.actions, [], 'CSI with intermediates must not act');
  t.fireTimers();
  assert.deepEqual(t.actions, [], 'no buffered ESC may fire after a complete CSI');
  assert.equal(t.pendingTimers(), 0);
});

test('an intermediate byte split across chunks still completes the sequence', () => {
  // The cursor-style sequence arriving as '\x1b[1 ' + 'q': the space is
  // buffered as part of the sequence, not handled as a jump press.
  const t = harness();
  t.h.data('\x1b[1 ');
  assert.deepEqual(t.actions, [], 'the buffered CSI must not act yet');
  t.h.data('q');
  assert.deepEqual(t.actions, [], 'split DECSCUSR must not jump on the space');
  t.fireTimers();
  assert.deepEqual(t.actions, [], 'no buffered ESC may fire after the completed sequence');
  assert.equal(t.pendingTimers(), 0);
});

test('Ctrl+C during a partial CSI still quits', () => {
  // A control byte can't continue a CSI, so it breaks the sequence and
  // is fed as a fresh key — the quit must land instead of being swallowed
  // by the half-finished escape.
  const t = harness();
  t.h.data('\x1b[1');
  assert.deepEqual(t.actions, [], 'the partial CSI must not act yet');
  t.h.data('\x03');
  assert.deepEqual(t.actions, ['quit'], 'Ctrl+C must quit even mid-sequence');
  assert.equal(t.pendingTimers(), 0, 'no buffered ESC may fire after the quit');
});

test('a never-ending escape sequence cannot grow the buffer without bound', () => {
  // ESC '[' followed by hundreds of parameter bytes and no final byte
  // used to keep appending to `buf` forever (a broken terminal, or
  // garbage pasted into the stream). The over-long sequence must be
  // dropped, and a real key pressed after it must still land.
  const t = harness();
  t.h.data('\x1b[' + '1'.repeat(500));
  assert.deepEqual(t.actions, [], 'the runaway sequence must not act');
  assert.equal(t.pendingTimers(), 0, 'no buffered ESC may linger after a dropped sequence');
  t.h.data(' ');
  assert.deepEqual(t.actions, ['jump'], 'keys after the garbage must still work');
  // The character that trips the cap is sequence syntax, not a
  // keypress: an intermediate space there must not jump. (It used to
  // be re-fed as fresh input, and space is the jump key.) 30 parameter
  // bytes bring the buffer exactly to the cap, so the space is the
  // tripping character; a space after the drop is a real key again.
  const u = harness();
  u.h.data('\x1b[' + '1'.repeat(30) + ' ');
  assert.deepEqual(u.actions, [], 'an intermediate space at the cap must not jump');
  u.h.data(' ');
  assert.deepEqual(u.actions, ['jump'], 'a real space after it still jumps');
});

test('unknown keys are ignored', () => {
  const t = harness();
  t.h.data('x');
  t.h.data('\x1b[Z'); // e.g. shift+tab — not a game key
  assert.deepEqual(t.actions, []);
});

test('focus in/out events map to their own actions, split or whole', () => {
  // DEC 1004: CSI I / CSI O as the terminal window gains/loses focus.
  // CSI O must not be confused with the SS3 prefix ESC O (arrow keys),
  // and a split focus event must recombine like any other sequence.
  const t = harness();
  t.h.data('\x1b[O');
  t.h.data('\x1b[I');
  assert.deepEqual(t.actions, ['focusOut', 'focusIn']);
  t.h.data('\x1b');
  t.h.data('[O');
  assert.deepEqual(t.actions, ['focusOut', 'focusIn', 'focusOut'],
    'a split focus-out must not become a quit');
  t.fireTimers();
  assert.deepEqual(t.actions, ['focusOut', 'focusIn', 'focusOut']);
  assert.equal(t.pendingTimers(), 0);
});

test('kitty CSI-u keys act like their legacy bytes, without the ESC window', () => {
  // Flag 1 (pushed in src/ansi.js): ESC is CSI 27u — unambiguous, so it
  // quits immediately instead of buffering for the split-sequence
  // window. Ctrl+C / Ctrl+Z / shift+space likewise keep their meaning.
  const t = harness();
  t.h.data('\x1b[27u');
  assert.deepEqual(t.actions, ['quit'], 'CSI 27u must quit at once');
  assert.equal(t.pendingTimers(), 0, 'an unambiguous ESC needs no buffering');
  t.h.data('\x1b[99;5u');  // Ctrl+C
  t.h.data('\x1b[100;5u'); // Ctrl+D
  t.h.data('\x1b[122;5u'); // Ctrl+Z
  t.h.data('\x1b[32;2u');  // shift+space
  assert.deepEqual(t.actions, ['quit', 'quit', 'quit', 'suspend', 'jump']);
  // Split across chunks it still recombines, like any CSI sequence.
  const u = harness();
  u.h.data('\x1b[2');
  u.h.data('7u');
  assert.deepEqual(u.actions, ['quit'], 'a split CSI 27u must still quit');
});

test('kitty chords that are not game keys stay ignored', () => {
  // The point of disambiguation: Alt+q used to arrive as ESC+q and quit
  // (buffered ESC, then q); as CSI 113;3u it is just an unknown chord.
  // Ctrl+[ (91;5u) is likewise no longer indistinguishable from ESC.
  const t = harness();
  t.h.data('\x1b[113;3u'); // Alt+q
  t.h.data('\x1b[91;5u');  // Ctrl+[
  t.h.data('\x1b[113;5u'); // Ctrl+q
  t.h.data('\x1b[13u');    // Enter in CSI-u form
  assert.deepEqual(t.actions, [], 'non-game CSI-u chords must not act');
  t.fireTimers();
  assert.deepEqual(t.actions, []);
  assert.equal(t.pendingTimers(), 0);
});

test('kitty key-release events do not act as presses', () => {
  // CSI <code>;<mods>:<event>u carries the event type when a terminal
  // reports it (1 press, 2 repeat, 3 release). The handler's regex
  // already accepted the :event suffix but ignored its value, so a
  // release of ESC/space/Ctrl+C acted as a fresh press — letting go of
  // space jumped again. Press and repeat (held-key auto-repeat, like
  // legacy bytes) still act; release never does.
  const t = harness();
  t.h.data('\x1b[27;1:3u');  // ESC released
  t.h.data('\x1b[32;1:3u');  // space released
  t.h.data('\x1b[99;5:3u');  // Ctrl+C released
  t.h.data('\x1b[122;5:3u'); // Ctrl+Z released
  assert.deepEqual(t.actions, [], 'a key release must not act');
  t.h.data('\x1b[32;1:1u');  // space pressed
  t.h.data('\x1b[32;1:2u');  // space held (repeat)
  assert.deepEqual(t.actions, ['jump', 'jump'], 'press and repeat must still act');
});

test('bracketed paste contents are swallowed, not played as keys', () => {
  // DEC 2004 (enabled in src/ansi.js): without it a paste arrived as
  // plain keystrokes — pasted 'q' quit, pasted spaces jumped. Between
  // CSI 200~ and CSI 201~ nothing is a key, even ESC sequences and a
  // near-miss terminator inside the content; keys work again after.
  const t = harness();
  t.h.data('\x1b[200~quit now \x1b[A\x03\x1a p r s\x1b[201~');
  assert.deepEqual(t.actions, [], 'pasted text must not act');
  t.h.data(' ');
  assert.deepEqual(t.actions, ['jump'], 'keys must work after the paste ends');
  // Terminator split across chunks, content with a broken near-match.
  const u = harness();
  u.h.data('\x1b[200~q\x1b[20x q');
  u.h.data('\x1b[20');
  u.h.data('1~q');
  assert.deepEqual(u.actions, ['quit'], 'only the real terminator ends the paste, then q quits');
  assert.equal(u.pendingTimers(), 0);
});

test('an unterminated paste cannot wedge input forever', () => {
  // A terminal that sends CSI 200~ but never the 201~ terminator used to
  // swallow every future keypress — including the Ctrl+C byte, which in
  // raw mode is the only quit there is. Past the swallow cap the paste
  // is given up on and keys count again.
  const t = harness();
  t.h.data('\x1b[200~' + 'x'.repeat(9000));
  assert.deepEqual(t.actions, [], 'the paste itself still does not act');
  t.h.data('q');
  assert.deepEqual(t.actions, ['quit'], 'keys must work again after the cap');
  // A paste under the cap that does terminate still swallows fully.
  const u = harness();
  u.h.data('\x1b[200~' + 'q'.repeat(8000) + '\x1b[201~');
  assert.deepEqual(u.actions, [], 'a long but terminated paste is still swallowed');
  u.h.data(' ');
  assert.deepEqual(u.actions, ['jump'], 'keys must work after it ends');
});

test('cancel() mid-chunk aborts the rest of that chunk', () => {
  // The CLI cancels on suspend/quit from inside onAction. Ctrl+Z and
  // space coalesced into one chunk used to suspend and then jump
  // anyway: cancel() cleared state but data() kept feeding the
  // characters after the one that triggered it. Later chunks are
  // fresh input and must still work.
  const actions = [];
  const timers = new Map();
  let nextId = 1;
  const h = createKeyHandler({
    onAction: (a) => { actions.push(a); if (a === 'suspend') h.cancel(); },
    setTimeoutFn: (fn) => { const id = nextId++; timers.set(id, fn); return id; },
    clearTimeoutFn: (id) => { timers.delete(id); },
  });
  h.data('\x1a q');
  assert.deepEqual(actions, ['suspend'], 'keys after Ctrl+Z in the same chunk are stale');
  h.data(' ');
  assert.deepEqual(actions, ['suspend', 'jump'], 'the next chunk is fresh input');
  // An empty chunk is no input: it must not re-arm the lone-ESC timer,
  // or repeated empty chunks delay an ESC-quit indefinitely.
  const t = harness();
  t.h.data('\x1b');
  t.h.data(''); t.h.data(''); t.h.data('');
  assert.equal(t.pendingTimers(), 1, 'empty chunks must not disturb the ESC window');
  t.fireTimers();
  assert.deepEqual(t.actions, ['quit'], 'the lone ESC still quits');
});

console.log(`\n${passed} tests passed ⌨️`);
