#!/usr/bin/env node
// Clawd Runner — terminal CLI. `claude-run` to play, ctrl+click the crab in your
// Claude Code statusline to launch (see tools/ for the clawd:// protocol setup).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Engine } from '../src/engine.js';
import { sanitizeHi, MIN_W, MIN_H } from '../src/util.js';
import { createKeyHandler } from '../src/input.js';
import { runSnapshot } from '../src/snapshot.js';
import { altScreenOn, altScreenOff, clear, setTitle, diffRows, syncFrame } from '../src/ansi.js';

const APP_TITLE = 'Claude Runner';

// The engine clamps frames to a MIN_W x MIN_H minimum (src/util.js), so on
// a smaller terminal every frame wraps into unreadable garbage. One
// predicate for that minimum, shared by the startup check and the resize
// handler: a 0x0 size (a pty that reports nothing yet, e.g. under
// `script`) is "unknown", not small — the resize event fixes it up when the
// terminal gets a real size — so only a real too-small size counts. The
// terminal minimum is one more than the frame minimum in each axis,
// because the CLI passes columns-1/rows-1 as the frame size.
const MIN_COLS = MIN_W + 1, MIN_ROWS = MIN_H + 1;
const isTooSmall = (cols, rows) => (cols > 0 && cols < MIN_COLS) || (rows > 0 && rows < MIN_ROWS);

const args = process.argv.slice(2).filter((a) => !a.startsWith('clawd://'));
if (args[0] === 'run') args.shift();
// A flag may be spelled `--name value` or `--name=value`. The `=` form
// used to be silently ignored: `--snapshot=8` fell through to interactive
// mode, `--seed=7` played a random run, `--skin=claude` stayed the crab.
// The space form must not swallow the next flag as its value either:
// `--seed --snapshot 8` (value forgotten) seeded NaN — a fixed
// deterministic run instead of a random one, with no signal anything
// was wrong. A following `--flag` means the value is missing, so the
// default applies; a negative number (`--seed -5`) is still a value.
const flag = (name) => args.some((a) => a === name || a.startsWith(name + '='));
const opt = (name, dflt) => {
  const i = args.findIndex((a) => a === name || a.startsWith(name + '='));
  if (i === -1) return dflt;
  if (args[i].startsWith(name + '=')) {
    const v = args[i].slice(name.length + 1);
    return v ? v : dflt;
  }
  const next = args[i + 1];
  return next && !next.startsWith('--') ? next : dflt;
};

if (flag('--help') || flag('-h')) {
  console.log(`Clawd Runner — the unofficial Claude Code minigame

  claude-run                play
  claude-run --snapshot N   render N frames of a bot run as plain text (debug/CI)
  claude-run --every N      with --snapshot: print every Nth tick (default 25)
  claude-run --seed S       deterministic run
  claude-run --skin claude  play as the Claude Code cloud instead of the crab
  claude-run --plain        no colors (NO_COLOR / TERM=dumb also work)

  legacy: clawd run also works

  keys: SPACE/↑/W jump · ↓/S duck (dive in mid-air) · P pause · R restart · Q/ESC/^D quit · ^Z suspend`);
  process.exit(0);
}

const HI_FILE = path.join(os.homedir(), '.claude-minigame.json');
function loadHi() {
  try {
    const hi = JSON.parse(fs.readFileSync(HI_FILE, 'utf8')).hi;
    // sanitizeHi() (src/util.js) is the shared guard, also used by the
    // Engine constructor: only a finite non-negative number is a high
    // score; anything else starts at 0.
    return sanitizeHi(hi);
  } catch { return 0; }
}
function saveHi(hi) {
  // Write a temp file and rename it over the target: writing in place
  // meant a crash or kill mid-write truncated the file, and loadHi()
  // then fell back to 0 — the best score lost to a half-finished
  // write. Rename within the same directory is atomic, so the file
  // is always either the old score or the new one. Errors still
  // swallow (a lost best score, not a crash), and the temp is cleaned
  // up so a failed save leaves nothing behind.
  const tmp = HI_FILE + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify({ hi }));
    fs.renameSync(tmp, HI_FILE);
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch { /* shrug */ }
  }
}

// A garbage --seed value (--seed abc) parses to NaN, which mulberry32
// coerces to one fixed stream — every typo'd run was the same
// deterministic game with no signal anything was wrong, the same
// failure the missing-value case (--seed --snapshot) was fixed for.
// A non-finite seed falls back to the random default; 0, negatives,
// and fractions are real seeds and pass through untouched.
const parsedSeed = Number(opt('--seed', NaN));
const seed = Number.isFinite(parsedSeed) ? parsedSeed : Date.now() % 2 ** 31;
// Pass the skin name through untouched (lowercased): sprites.js owns
// which names exist and the fallback for unknown ones, so the CLI keeps
// no copy of the valid set to drift from the registry. Absent/empty
// stays undefined so the Engine/snapshot default applies.
const skin = opt('--skin', undefined)?.toLowerCase();
// One color decision for both modes. --plain used to reach only the
// snapshot: interactive play ignored it and always emitted truecolor,
// so a terminal (or user) that cannot do color had no way to say so.
// NO_COLOR (presence, any value, per no-color.org) and TERM=dumb are
// the standard degraded-terminal signals and count the same way.
const useColor = !flag('--plain') && !('NO_COLOR' in process.env) && process.env.TERM !== 'dumb';

// ---------- snapshot mode: headless bot run, prints frames ----------
// Lives in src/snapshot.js: the CLI's top level reads as arg parsing →
// mode dispatch → interactive setup. Exits the process when done, so
// interactive mode never runs after it.
if (flag('--snapshot')) {
  runSnapshot({
    frames: opt('--snapshot', 8),
    every: opt('--every', 25),
    seed,
    hi: loadHi(),
    skin,
    color: useColor,
  });
}

// ---------- interactive mode ----------
if (!process.stdout.isTTY || !process.stdin.isTTY) {
  console.error('clawd needs a real terminal (try running it directly, not piped).');
  process.exit(1);
}
// The engine clamps to a MIN_W x MIN_H minimum, so on a smaller terminal
// the smallest frame wraps every line into unreadable garbage —
// unplayable, and no clearer than a crash. Refuse up front with the size
// needed.
const cols = process.stdout.columns, rows = process.stdout.rows;
if (isTooSmall(cols, rows)) {
  console.error(`clawd needs a bigger terminal — at least ${MIN_COLS}x${MIN_ROWS}, yours is ${cols}x${rows}.`);
  process.exit(1);
}

const game = new Engine({
  width: process.stdout.columns - 1,
  height: process.stdout.rows - 1,
  seed,
  hi: loadHi(),
  skin,
});

process.title = APP_TITLE;

let savedHi = game.hi;
// Declared up here (not `const` at the bottom with the interval) so cleanup()
// never trips over the temporal dead zone if startup throws before the timer
// exists — the exit handler still has to restore the terminal then.
let timer = null;
let cleanedUp = false;
// Last frame actually written, as row strings: diffRows() skips the write
// when the new frame is identical, so the title screen and a paused game
// stop re-emitting the same rows 40x/s, and emit only the changed rows
// otherwise. Reset to null on resize — the clear below wipes the screen,
// so the next frame must be re-emitted even if identical.
let lastRows = null;
// Whether the frame on screen was rendered while the game was static
// (title/paused/settled death): the static skip below must not eat the
// first frame of a newly static state — pausing mid-run changes the
// screen to PAUSED, so the transition tick still renders and only
// later ticks skip.
let lastWasStatic = false;
// A mid-game shrink below the minimum: the engine clamps frames to
// MIN_W x MIN_H, so on a smaller terminal every frame wraps into
// unreadable garbage — and the game keeps running blind, so the crab can
// die while the player can't see. Freeze the sim and show one short line
// instead of frames until the terminal grows back.
let tooSmall = false;
let pausedByShrink = false;
// Auto-pause on focus loss (DEC 1004, src/ansi.js): alt-tabbing away
// mid-run used to leave the crab running blind until it died. Only a
// pause this flag caused is undone on focus-in — a manual P pause made
// before alt-tabbing stays paused when the player comes back.
let pausedByFocus = false;
let focused = true;
// Suspended via Ctrl+Z, but the process never actually stopped: SIGTSTP
// only stops the process where the terminal has job control, and without
// it the shell never takes the terminal back — so the game must not keep
// painting frames onto the main screen in cooked mode. The
// interval below stays silent while this is set, and SIGCONT clears it.
// On a real terminal the process stops before the next tick anyway, so
// the flag only ever fires where SIGTSTP doesn't stop.
let suspended = false;
// One place for the persistence rule, used both by the interval (death saves
// a beaten best promptly) and by cleanup (quit mid-run must not lose one).
function saveIfBeaten() {
  if (game.hi > savedHi) { savedHi = game.hi; saveHi(savedHi); }
}
function cleanup(msg = '') {
  if (cleanedUp) return;
  cleanedUp = true;
  saveIfBeaten();
  clearInterval(timer);
  // Terminal restore must never throw: cleanup() also runs from the
  // uncaught-exception path, and a throw there would strand the terminal
  // in raw mode on the alt screen a second time.
  try { if (process.stdin.isTTY) process.stdin.setRawMode(false); } catch { /* already gone */ }
  try { process.stdout.write(altScreenOff); } catch { /* stdout already broken */ }
  if (msg) console.log(msg);
}

// Registered before raw mode / the alt screen are entered, so a throw
// during startup still restores the terminal instead of stranding it.
process.on('exit', () => cleanup());
// Every fatal signal ends the same way — restore the terminal, then exit
// 0 — so one shared handler covers them all: a change to the shutdown
// path can't silently leave one signal stranding the terminal in raw mode
// on the alt screen. SIGTERM / SIGHUP / SIGQUIT bypass the normal exit
// path, and Ctrl+\ (SIGQUIT) used to kill the process by default
// disposition; all four restore first, like Ctrl+C does.
function shutdown() { cleanup(); process.exit(0); }
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGHUP', shutdown);
process.on('SIGQUIT', shutdown);
// A throw inside the 40 fps loop (or anywhere else) used to do the same:
// die with the terminal unusable. Restore, report the error, exit 1.
process.on('uncaughtException', (err) => { cleanup(); console.error(err); process.exit(1); });

process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.setEncoding('utf8');
process.stdout.write(setTitle(APP_TITLE) + altScreenOn);

// ESC/arrow-key disambiguation lives in src/input.js: a lone ESC chunk is
// buffered briefly so a split arrow-key sequence can't quit the game mid-run.
const keys = createKeyHandler({
  onAction: (action) => {
    if (action === 'quit') {
      keys.cancel();
      cleanup(`thanks for playing! best: ${game.hi} — run \`claude-run\` anytime 🦀`);
      process.exit(0);
    }
    if (action === 'suspend') {
      // Ctrl+Z in raw mode arrives as a byte (ISIG is off, so the driver
      // never sends SIGTSTP itself): stop ourselves so the shell can take
      // the terminal back, and let SIGCONT bring the game back. Drop any
      // half-typed escape sequence first, or its timer would fire the
      // moment we resume and quit the game out from under the player.
      keys.cancel();
      try { process.stdin.setRawMode(false); } catch { /* already gone */ }
      process.stdout.write(altScreenOff);
      suspended = true;
      process.kill(process.pid, 'SIGTSTP');
      return;
    }
    if (action === 'focusOut') {
      focused = false;
      if (game.mode === 'run' && !game.paused) { game.paused = true; pausedByFocus = true; }
      return;
    }
    if (action === 'focusIn') {
      focused = true;
      // Hand the pause to the shrink guard if the terminal is still too
      // small — regrowing is what may unpause then, not this focus-in.
      if (pausedByFocus) {
        if (tooSmall) pausedByShrink = true; else game.paused = false;
        pausedByFocus = false;
      }
      return;
    }
    // Manual pause/restart takes ownership of the pause state: an
    // auto-pause flag left set would later undo a manual pause — focus
    // out auto-pauses, R restarts, P pauses by hand, then focus-in
    // "resumed" the auto-pause and unpaused the manual one (same via
    // shrink + P + P + regrow). The player touching P/R means the guards
    // no longer own whatever pause comes next.
    if (action === 'pause' || action === 'restart') {
      pausedByFocus = false;
      pausedByShrink = false;
    }
    game.input(action);
  },
});
process.stdin.on('data', (key) => keys.data(key));

// Apply the terminal's current size: shrink-freeze, regrow hand-off, or
// a plain resize+clear. Called from the resize event and from SIGCONT —
// a resize that happens while suspended is dropped by the handler below
// (painting then would wipe the shell's screen), so resume must re-read
// the size itself or a terminal shrunk during Ctrl+Z comes back rendering
// full frames into a too-small window, crab running blind. `redraw`
// forces the too-small line out again even when already small: SIGCONT
// re-enters the alt screen with a clear, which wipes the warning line
// while the interval stays silent, leaving a blank frozen screen.
function applySize(redraw = false) {
  const cols = process.stdout.columns, rows = process.stdout.rows;
  // Shrunk below the minimum mid-game: freeze instead of wrapping
  // 60-wide frames into garbage. A 0x0 size is "unknown", not small —
  // same as the startup check — so it still takes the normal path and a
  // later resize with a real size fixes it up. The line is written once,
  // on the transition: the interval below stays silent while tooSmall.
  if (isTooSmall(cols, rows)) {
    const entered = !tooSmall;
    if (entered) {
      tooSmall = true;
      if (game.mode === 'run' && !game.paused) { game.paused = true; pausedByShrink = true; }
    }
    if (entered || redraw) {
      process.stdout.write(`${clear}\x1b[Htoo small — enlarge to ${MIN_COLS}x${MIN_ROWS}\r\n`);
      lastRows = null;
    }
    return;
  }
  if (tooSmall) {
    tooSmall = false;
    // Regrowing while unfocused must not unpause blind: hand the pause
    // to the focus guard, so focus-in is what resumes the run.
    if (pausedByShrink) {
      if (focused) game.paused = false; else pausedByFocus = true;
      pausedByShrink = false;
    }
  }
  game.resize(cols - 1, rows - 1);
  process.stdout.write(clear);
  lastRows = null;
}

process.stdout.on('resize', () => {
  // Suspended but never stopped: don't wipe the shell's main screen with
  // a clear or a too-small line while the game is meant to be frozen.
  // SIGCONT re-reads the size via applySize(), so nothing is lost.
  if (suspended) return;
  applySize();
});

process.stdin.on('error', shutdown);
// Stdin ending (pty master closed without SIGHUP, embedded terminal
// gone) must end the game too — otherwise it keeps painting with no
// input path left to quit through.
process.stdin.on('end', shutdown);
// A dead stdout (terminal closed, output piped somewhere gone) must end
// the game, not leave it drawing into the void on a broken stream.
process.stdout.on('error', shutdown);

let last = Date.now();
// Resuming from Ctrl+Z: the shell sends SIGCONT on `fg`. Re-enter raw
// mode and the alt screen from scratch — the shell may have printed
// job-control noise on the main screen while we were stopped — and reset
// the clock so the first tick after resume is not a huge clamped step.
// Registered here, after `last` exists, rather than with the other
// signal handlers above: a SIGCONT can only arrive once the event loop
// is running, but there is no reason to lean on that.
process.on('SIGCONT', () => {
  suspended = false;
  try { process.stdin.setRawMode(true); } catch { /* stdin gone — the error handler exits */ }
  process.stdout.write(setTitle(APP_TITLE) + altScreenOn);
  lastRows = null;
  last = Date.now();
  // The terminal may have been resized while suspended — those resize
  // events were dropped above, so re-apply the size now (redraw: the
  // alt-screen clear just wiped any too-small line).
  applySize(true);
});
timer = setInterval(() => {
  // Suspended via Ctrl+Z but never stopped (no job control): freeze the
  // sim and stay silent instead of painting frames onto the main screen.
  if (suspended) return;
  const now = Date.now();
  // Clamp both ways: a backwards clock must not feed a negative step into
  // the sim (engine.tick also ignores those, this keeps `last` sane too).
  const dt = Math.max(0, Math.min(0.05, (now - last) / 1000));
  last = now;
  // A terminal shrunk below the minimum shows the too-small line instead
  // of frames — and the sim must freeze with it. This return used to sit
  // after tick(), so it only skipped the render: pressing P while small
  // unpaused the game (the shrink handler's pause is just a flag) and the
  // crab kept running blind behind the warning line, score climbing, able
  // to die unseen. Skipping the tick too keeps the run frozen until regrow.
  if (tooSmall) return;
  game.tick(dt);
  if (game.mode === 'dead') saveIfBeaten();
  // A title, paused, or settled-death screen never changes between ticks
  // (the engine pins that with isFrameStatic), so composing it 40x/s is
  // pure waste — the diff would drop the identical frame anyway. Skip
  // diff would drop the identical frame anyway. Skip the render once the
  // static frame is on screen; lastRows === null after a resize or SIGCONT
  // means the screen was cleared and still needs its first frame, and
  // lastWasStatic === false means the state just became static (e.g. the
  // pause key was just pressed), so the transition frame still renders.
  if (game.isFrameStatic && lastRows !== null && lastWasStatic) return;
  const rows = game.renderRows({ color: useColor });
  // Synchronized output (DEC 2026, src/ansi.js): a supporting terminal
  // paints the whole frame atomically instead of mid-write, so the 40 fps
  // redraw can't tear. Diffed-out frames emit nothing, markers included.
  process.stdout.write(syncFrame(diffRows(lastRows, rows)));
  lastRows = rows;
  lastWasStatic = game.isFrameStatic;
}, 25); // ~40 fps for smoother scrolling
