// Keyboard disambiguation for raw-mode terminals.
//
// Arrow keys arrive as escape sequences (e.g. '\x1b[A'), but a terminal may
// split the sequence across `data` chunks. A lone '\x1b' chunk is ambiguous:
// it could be ESC (quit) or the head of a split arrow key. Quitting on it
// immediately means a split ↑/↓ can kill the game mid-run.
//
// This buffers a lone ESC for 50 ms and only treats it as a quit when
// nothing follows. A second chunk recombines into the full sequence.
// Pure logic — no terminal I/O — so it can be unit tested.
//
// Chunks are tokenized one character at a time: under load a terminal can
// coalesce several keypresses into a single `data` chunk (two quick spaces,
// an arrow key plus the next press, a trailing ESC), and the old code handled
// the whole chunk as one key, so every press in it was silently dropped.

export function createKeyHandler({ onAction = () => {}, setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout } = {}) {
  let pending = null; // timeout id while a lone ESC / partial sequence is buffered
  let buf = '';       // buffered ESC or partial sequence (e.g. '\x1b[')
  // Bumped by cancel(): a cancel issued from inside onAction (the CLI
  // cancels on suspend/quit) must abort the rest of the chunk being
  // fed, not just clear state — Ctrl+Z and space coalesced into one
  // chunk used to suspend and then jump anyway, because data() kept
  // feeding the characters after the one that triggered the cancel.
  let generation = 0;
  // Bracketed paste (DEC 2004, enabled in src/ansi.js): between CSI 200~
  // and CSI 201~ every character is pasted text, not a keypress — a
  // pasted 'q' used to quit and pasted spaces jumped. Swallow the whole
  // paste, tracking how much of the terminator has matched so far (it
  // can split across chunks, and paste content can contain ESC).
  let pasting = false;
  let pasteMatch = 0;
  let pasteLen = 0;
  const PASTE_END = '\x1b[201~';
  // Cap on swallowed paste: a terminal that sends CSI 200~ but never the
  // 201~ terminator (crashed mid-paste, broken multiplexer) would
  // otherwise wedge input forever — every future keypress swallowed,
  // including the Ctrl+C byte, which in raw mode is the only quit there
  // is. Past the cap the paste is given up on and input counts as keys
  // again; the tail of a real paste that long acting as keys is the
  // pre-2004 behavior, far better than an unquittable game. 8192 is far
  // beyond any accidental paste into a game terminal.
  const MAX_PASTE_LEN = 8192;
  // Longest real key sequence is about a dozen chars (mouse reports,
  // kitty keyboard protocol); the game only ever completes arrows and
  // SS3 keys, so anything past this is a broken terminal or garbage
  // input, not a key — a never-ending parameter run (ESC '[' + digits
  // forever, no final byte) used to grow `buf` without bound.
  const MAX_SEQ_LEN = 32;
  // How long a lone ESC / partial sequence is buffered before it counts
  // as a quit (or is dropped): long enough for a split arrow key's tail
  // to arrive, short enough that ESC-quit still feels instant. Fixed —
  // no caller ever tuned it, so it is not a factory option.
  const ESC_WINDOW_MS = 50;
  // Byte classes of a CSI / SS3 sequence (ECMA-48): parameter bytes 0x30–0x3f
  // (digits, ';', '?', '<', '=', '>', '!'), intermediates 0x20–0x2f, and
  // final bytes 0x40–0x7e. Anything else can't continue a sequence.
  const isParam = (ch) => ch >= '0' && ch <= '?';        // 0x30–0x3f
  const isIntermediate = (ch) => ch >= ' ' && ch <= '/'; // 0x20–0x2f
  const isFinal = (ch) => ch >= '@' && ch <= '~';        // 0x40–0x7e

  function arm() {
    pending = setTimeoutFn(() => {
      pending = null;
      const seq = buf; buf = '';
      // Only a lone ESC counts as quit; a partial CSI that never completed
      // (e.g. ESC '[' with no final byte) is dropped, never treated as ESC.
      if (seq === '\x1b') handle('\x1b');
    }, ESC_WINDOW_MS);
  }

  function handle(key) {
    // Ctrl+D (\x04) quits too: raw mode turns ISIG off, so the driver
    // never turns it into EOF — the byte just arrives, and it used to
    // be ignored, leaving a game whose stdin had closed (pty master
    // gone, embedded terminal) painting with no keyboard way out.
    if (key === 'q' || key === 'Q' || key === '\x03' || key === '\x04' || key === '\x1b') return void onAction('quit');
    // Ctrl+Z: raw mode turns ISIG off, so the driver never sends SIGTSTP
    // for it — the byte just arrives. Report it and let the CLI stop and
    // resume the game itself, or the game could never be suspended at all.
    if (key === '\x1a') return void onAction('suspend');
    if (key === ' ' || key === '\x1b[A' || key === '\x1bOA' || key === 'w' || key === 'W') return void onAction('jump');
    if (key === '\x1b[B' || key === '\x1bOB' || key === 's' || key === 'S') return void onAction('duck');
    if (key === 'p' || key === 'P') return void onAction('pause');
    // Focus reporting (DEC 1004, enabled in src/ansi.js): CSI I / CSI O
    // when the terminal window gains/loses keyboard focus. Not keys —
    // the CLI auto-pauses on focus-out and resumes on focus-in. Distinct
    // from the SS3 arrows above: those are ESC O A, this is ESC [ O.
    if (key === '\x1b[I') return void onAction('focusIn');
    if (key === '\x1b[O') return void onAction('focusOut');
    if (key === '\x1b[200~') { pasting = true; pasteMatch = 0; pasteLen = 0; return; }
    // Kitty keyboard protocol (flag 1 pushed in src/ansi.js): keys with
    // no unambiguous legacy byte arrive as CSI <code>;<mods>u, mods =
    // 1 + bitmask (shift 1, alt 2, ctrl 4, super 8, caps 64, num 128).
    // Only the chords the game already acts on are mapped, with the same
    // meaning as their legacy bytes: ESC (27, no ctrl/alt/super — Ctrl+[
    // is 91;5u now and must NOT quit), Ctrl+C, Ctrl+Z, and space (32;
    // shift+space is 32;2u, plain space still arrives as text). Alt+q
    // (113;3u) is ignored instead of reading as ESC-then-q and quitting.
    const csiU = key.match(/^\x1b\[(\d+)(?:;(\d+)(?::(\d+))?)?u$/);
    if (csiU) {
      // Event type (when reported): 1 press, 2 repeat, 3 release. A
      // release is not a press — letting go of space must not jump
      // again. Repeat keeps acting, like legacy auto-repeat bytes.
      if (csiU[3] === '3') return;
      const code = Number(csiU[1]);
      const mods = (csiU[2] ? Number(csiU[2]) : 1) - 1;
      const ctrl = mods & 4, alt = mods & 2, sup = mods & 8;
      if (code === 27 && !ctrl && !alt && !sup) return void onAction('quit');
      if (code === 99 && ctrl) return void onAction('quit');    // Ctrl+C
      if (code === 100 && ctrl) return void onAction('quit');   // Ctrl+D
      if (code === 122 && ctrl) return void onAction('suspend'); // Ctrl+Z
      if (code === 32 && !ctrl && !alt && !sup) return void onAction('jump');
      return; // any other CSI-u key is not a game key
    }
    if (key === 'r' || key === 'R') return void onAction('restart');
    // unknown keys are ignored
  }

  function cancel() {
    generation++;
    if (pending !== null) { clearTimeoutFn(pending); pending = null; }
    buf = '';
    // The paste state is pending input too: leaving it set would keep
    // swallowing keys after a suspend/quit reset until the terminator
    // or the swallow cap, wedging input through the reset path.
    pasting = false; pasteMatch = 0; pasteLen = 0;
  }

  // Feed one character of a chunk into the sequence state machine. A chunk
  // is processed left to right; a character that can't continue the buffered
  // partial sequence ends it — a complete sequence is handled, a broken one
  // is dropped — and the character itself is then fed again as fresh input,
  // so no keypress is ever lost to the sequence it followed.
  function feed(ch) {
    if (pasting) {
      if (++pasteLen > MAX_PASTE_LEN) {
        // Unterminated paste: give up on it (see MAX_PASTE_LEN) and feed
        // this character as fresh input, so no keypress is lost to it.
        pasting = false; pasteMatch = 0;
        feed(ch);
        return;
      }
      // Only the exact terminator ends the paste; a partial match that
      // breaks (paste content containing ESC[20x) restarts the match,
      // with an ESC still counting as a possible terminator head.
      if (ch === PASTE_END[pasteMatch]) {
        if (++pasteMatch === PASTE_END.length) { pasting = false; pasteMatch = 0; }
      } else {
        pasteMatch = ch === '\x1b' ? 1 : 0;
      }
      return;
    }
    if (buf === '') {
      if (ch === '\x1b') buf = '\x1b';
      else handle(ch);
      return;
    }
    if (buf === '\x1b') {
      if (ch === '\x1b') return; // double ESC: re-buffer, quit exactly once via the timer
      if (ch === '[' || ch === 'O') { buf += ch; return; }
      // A lone ESC followed by a key that can't start a sequence was a quit
      // press, not the head of one: fire it, then handle the key itself.
      buf = '';
      handle('\x1b');
      feed(ch);
      return;
    }
    if (buf === '\x1bO') {
      // SS3: one final byte completes it (e.g. ESC O A = ↑ in application
      // cursor-key mode). Anything else breaks the sequence.
      if (isFinal(ch)) { const seq = buf + ch; buf = ''; handle(seq); }
      else { buf = ''; feed(ch); }
      return;
    }
    // CSI: parameter / intermediate bytes extend it, a final byte ends it.
    // A sequence that never ends (or never completes) is dropped once it
    // passes MAX_SEQ_LEN instead of buffering forever. The character that
    // trips the cap is dropped with it, not re-fed: parameter and
    // intermediate bytes are sequence syntax, not keypresses — re-feeding
    // one let an intermediate space (0x20) jump the crab.
    if (isParam(ch) || isIntermediate(ch)) {
      if (buf.length >= MAX_SEQ_LEN) { buf = ''; return; }
      buf += ch; return;
    }
    if (isFinal(ch)) { const seq = buf + ch; buf = ''; handle(seq); return; }
    buf = '';
    feed(ch);
  }

  // Feed one raw-mode `data` chunk. Chunks are usually single keys or a whole
  // escape sequence, but may also be a fragment of one — including fragments
  // split into three or more pieces (ESC, '[', 'A'), which the old code
  // dropped: the '[' fragment was handled as a dead sequence and the 'A'
  // then arrived alone and was ignored — or several keys coalesced into one
  // chunk. The state machine above sorts all of that out one character at a
  // time; `buf` carries a partial sequence across chunks.
  function data(key) {
    // An empty chunk is no input at all: it must not clear and re-arm
    // the lone-ESC timer, or repeated empty chunks would delay an
    // ESC-quit indefinitely.
    if (!key) return;
    if (pending !== null) { clearTimeoutFn(pending); pending = null; }
    const gen = generation;
    for (const ch of key) {
      if (generation !== gen) return; // cancel() mid-chunk: the rest is stale
      feed(ch);
    }
    if (buf !== '') arm();
  }

  return { data, cancel };
}
