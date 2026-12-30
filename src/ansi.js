// Minimal ANSI toolkit. No deps, truecolor (Windows Terminal, iTerm2, etc).

// Internal only: no importer uses ESC directly (bin imports the built
// sequences, render imports COLORS/RESET), so it is not exported.
const ESC = '\x1b';
export const RESET = `${ESC}[0m`;

// Color table. Keys are single chars so the render grid can store one per cell.
export const COLORS = {
  O: `${ESC}[38;2;217;119;87m`,        // Clawd orange (#D97757)
  o: `${ESC}[2;38;2;217;119;87m`,      // dim orange
  B: `${ESC}[1;38;2;217;119;87m`,      // bold orange
  G: `${ESC}[38;2;128;166;100m`,       // cactus green
  g: `${ESC}[38;2;86;112;70m`,         // dim cactus (night / far)
  M: `${ESC}[38;2;197;134;192m`,       // bug magenta
  P: `${ESC}[38;2;160;120;220m`,       // glitch purple flyer
  C: `${ESC}[38;2;124;114;236m`,       // Claude Code blue-violet (the runner)
  E: `${ESC}[38;2;104;86;72m`,         // distant dune silhouette
  c: `${ESC}[38;2;196;200;210m`,       // near cloud (bright)
  y: `${ESC}[38;2;240;201;120m`,       // sun
  t: `${ESC}[38;2;170;150;120m`,       // dust / sand
  D: `${ESC}[2m`,                      // dim
  W: `${ESC}[97m`,                     // bright white
  Y: `${ESC}[1;33m`,                   // score flash
  R: `${ESC}[1;31m`,                   // game over
  S: `${ESC}[2;36m`,                   // night stars
};

// Focus reporting (DEC 1004) rides with the alt screen: a supporting
// terminal sends CSI I / CSI O as its window gains/loses keyboard focus,
// so the CLI can auto-pause a run the player alt-tabbed away from instead
// of letting the crab die unseen. Terminals without it ignore the mode
// and simply never send the events — the old behavior. The reset must
// precede leaving the alt screen, or the shell inherits focus events it
// never asked for (they would arrive as stray CSI I/O at the prompt).
//
// The kitty keyboard protocol's disambiguate flag (CSI >1u, a push onto
// the terminal's keyboard-mode stack) rides along the same way: a
// supporting terminal (kitty, Ghostty, WezTerm, foot, recent Konsole)
// then reports ESC as CSI 27u and Ctrl chords as CSI <code>;5u instead
// of ambiguous legacy bytes, so ESC quits instantly with no 50 ms
// disambiguation window and Alt+key no longer reads as ESC-then-key.
// Plain text and arrows keep their legacy forms under flag 1, and
// terminals without the protocol ignore the push entirely — the input
// handler accepts both encodings, so nothing changes there. The pop
// (CSI <u) must precede leaving the alt screen, per the spec, or the
// shell inherits CSI-u encoding it never asked for. Bundling push/pop
// into these two constants keeps every entry/exit path (startup,
// cleanup, Ctrl+Z suspend, SIGCONT resume) balanced by construction.
// Bracketed paste (DEC 2004) rides along too: without it a paste into
// the terminal arrives as plain keystrokes, so pasted text containing
// 'q' quit the game and spaces jumped. With it the terminal wraps the
// paste in CSI 200~ / CSI 201~ and src/input.js swallows the contents.
// Reset before leaving the alt screen, like the modes above, or the
// shell's own bracketed-paste setting is clobbered.
export const altScreenOn = `${ESC}[?1049h${ESC}[?1004h${ESC}[?2004h${ESC}[>1u${ESC}[?25l${ESC}[2J${ESC}[H`;
export const altScreenOff = `${ESC}[<u${ESC}[?2004l${ESC}[?1004l${ESC}[?1049l${ESC}[?25h`;
export const clear = `${ESC}[2J`;

// Row-level frame diff — the cheap half of the buffer-diffing terminal UIs
// (blessed, Ink) use: they only emit what changed since the last frame.
// Full per-cell diffing is overkill here, but whole-frame dedup left ~78%
// of the bytes on the table: measured on a 120-tick bot run, only ~2 of 18
// rows change per frame on average (max 5) — the ground scrolls one row at
// a time and the crab animates every other tick, while the sky, HUD and
// help line sit still for frames at a time. So emit only the changed rows,
// each positioned with an absolute cursor move; unchanged rows are never
// re-emitted. Returns '' when the frame is unchanged, so the caller can
// skip the write entirely. Every row is exactly W cells wide (render()
// paints every cell), so overwriting a row can never leave stale trailing
// characters from the previous frame. The CLI renders rows and diffs them
// directly, so a frame is never joined into one string just to be split
// apart again. `prevRows` may be null/[] for the first frame, which emits
// every row; a shorter new frame never clears stale bottom rows, so the
// caller must reset its previous rows on resize.
// Cursor-home prefix per row, precomputed: interpolating the row
// number into a template literal for every changed row of every frame
// cost ~40% of diffRows' time in micro-benchmarks (number-to-string
// plus template assembly for a string that never changes). Rows past
// the table (never in the game — MAX_H is 30) fall back to building it.
const ROW_PREFIX = Array.from({ length: 64 }, (_, r) => `${ESC}[${r + 1};1H`);
export function diffRows(prevRows, rows) {
  const prev = prevRows || [];
  let out = '';
  for (let r = 0; r < rows.length; r++) {
    if (prev[r] !== rows[r]) out += (ROW_PREFIX[r] || `${ESC}[${r + 1};1H`) + rows[r];
  }
  return out;
}

// Synchronized output (DEC 2026): `ESC[?2026h` asks a supporting terminal
// to hold everything until `ESC[?2026l`, then paint the block atomically —
// no tearing if the terminal repaints mid-frame at 40 fps. Terminals that
// don't know the mode ignore the set/reset (private modes are a no-op by
// convention), and multiplexers that drop the markers just fall back to
// painting as the bytes arrive — the old behavior, never breakage.
// Supported by iTerm2, Kitty, WezTerm, Ghostty, Alacritty ≥ 0.13, modern
// xterm, and Windows Terminal; VTE/gnome-terminal not yet. Both markers ride
// in the same write as the frame, so they always pair in the stream — a kill
// between ticks can't strand the terminal in sync mode.
// Internal only: the only consumer is syncFrame() below — no importer
// uses the markers directly, so they are not exported.
const syncStart = `${ESC}[?2026h`;
const syncEnd = `${ESC}[?2026l`;
// Wrap one emitted frame. Empty output stays empty, so a deduped frame
// emits no bare markers at all.
export function syncFrame(out) {
  return out ? syncStart + out + syncEnd : '';
}
export const setTitle = (title) => `${ESC}]0;${String(title).replace(/[\x00-\x1f\x7f]/g, '')}\x07`;
