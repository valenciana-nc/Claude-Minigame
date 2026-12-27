// Headless CLI tests for bin/clawd.js (snapshot mode + arg handling).
// Snapshot mode runs without a TTY, so it can be exercised with spawnSync.
// Run: npm test
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'clawd.js');

let passed = 0;
function test(name, fn) {
  fn();
  console.log('  ok - ' + name);
  passed++;
}

function run(args, env = {}) {
  // A 9999-frame snapshot run prints ~15 MB; spawnSync's 1 MB default
  // maxBuffer would kill it, so allow plenty of headroom.
  const merged = { ...process.env, ...env };
  if (!('NO_COLOR' in env)) delete merged.NO_COLOR; // the outer shell's preference must not leak into color assertions
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: merged });
}

function frameCount(out) {
  return out.split('\n').filter((l) => l.startsWith('--- frame')).length;
}

// Strip ANSI escapes from captured PTY output, so assertions can match the
// plain text (the color state machine wraps letters in their own escapes,
// so literals like 'P A U S E D' never appear raw). Shared by the two PTY
// tests below that read text out of the stream.
const strip = (s) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

test('--snapshot=2 prints 2 frames (equals form)', () => {
  const r = run(['--snapshot=2', '--plain', '--seed', '7']);
  assert.equal(r.status, 0, 'the --flag=value form must reach snapshot mode');
  assert.equal(frameCount(r.stdout), 2, 'expected the 2 requested frames');
});

test('--seed=7 matches --seed 7 output', () => {
  const a = run(['--snapshot', '2', '--plain', '--seed=7']);
  const b = run(['--snapshot', '2', '--plain', '--seed', '7']);
  assert.equal(a.status, 0);
  assert.equal(a.stdout, b.stdout, 'both spellings must seed the same run');
});

test('empty --flag= values fall back to their defaults', () => {
  // opt() returns the default when the `=` value is empty; the fallback
  // was untested, so a regression here would silently change the run.
  const emptySnap = run(['--snapshot=', '--plain', '--seed', '7']);
  const explicitSnap = run(['--snapshot', '8', '--plain', '--seed', '7']);
  assert.equal(emptySnap.status, 0, 'an empty --snapshot= must still run');
  assert.equal(frameCount(emptySnap.stdout), 8, 'an empty --snapshot= must mean the 8-frame default');
  assert.equal(emptySnap.stdout, explicitSnap.stdout, '--snapshot= must equal --snapshot 8');
  const emptySkin = run(['--snapshot', '2', '--plain', '--seed', '7', '--skin=']);
  const defaultSkin = run(['--snapshot', '2', '--plain', '--seed', '7']);
  assert.equal(emptySkin.status, 0);
  assert.equal(emptySkin.stdout, defaultSkin.stdout, 'an empty --skin= must mean the clawd default');
  const emptySeed = run(['--snapshot', '2', '--plain', '--seed=']);
  assert.equal(emptySeed.status, 0, 'an empty --seed= must fall back to a random seed, not crash');
  assert.equal(frameCount(emptySeed.stdout), 2, 'the fallback seed must still produce the requested frames');
});

test('a flag does not swallow the next flag as its value', () => {
  // `--seed --snapshot 40` (value forgotten) used to consume
  // '--snapshot' as the seed: Number('--snapshot') is NaN, and the NaN
  // seed made every run the same fixed deterministic game instead of a
  // random one. A following --flag means the value is missing, so the
  // random default applies and two runs differ.
  const a = run(['--seed', '--snapshot', '40', '--every', '25', '--plain']);
  const b = run(['--seed', '--snapshot', '40', '--every', '25', '--plain']);
  assert.equal(a.status, 0);
  assert.equal(frameCount(a.stdout), 40, 'the --snapshot value must still be honored');
  assert.notEqual(a.stdout, b.stdout, 'a swallowed flag must not pin a deterministic seed');
  // A negative number is still a value, not a flag.
  const neg = run(['--snapshot', '2', '--plain', '--seed', '-5']);
  const negEq = run(['--snapshot', '2', '--plain', '--seed=-5']);
  assert.equal(neg.status, 0);
  assert.equal(neg.stdout, negEq.stdout, '--seed -5 must seed the same run as --seed=-5');
});

test('--skin=claude snapshot renders the cloud skin', () => {
  // '▟' only appears in the cloud sprite's rounded corners, never in the
  // crab or the scenery, so it distinguishes the skins in plain mode.
  const claude = run(['--snapshot', '1', '--plain', '--seed', '7', '--skin=claude']);
  const clawd = run(['--snapshot', '1', '--plain', '--seed', '7']);
  assert.equal(claude.status, 0);
  assert.ok(claude.stdout.includes('▟'), 'claude skin must render its cloud sprite');
  assert.ok(!clawd.stdout.includes('▟'), 'default skin must stay the crab');
});

test('a poisoned hi file falls back to 0 instead of printing Infinity or junk in the HUD', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clawd-hi-'));
  try {
    for (const bad of ['{"hi": 1e400}', '{"hi": "abc"}', '{"hi": -5}']) {
      fs.writeFileSync(path.join(home, '.claude-minigame.json'), bad);
      const r = run(['--snapshot', '1', '--every', '1', '--plain', '--seed', '7'], { HOME: home });
      assert.equal(r.status, 0);
      assert.ok(r.stdout.includes('HI 00000'), `poisoned hi ${bad} must fall back to HI 00000`);
      assert.ok(!r.stdout.includes('Infinity') && !r.stdout.includes('abc'), 'no poisoned value may reach the HUD');
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('--every larger than the tick budget still prints every requested frame', () => {
  const r = run(['--snapshot', '2', '--every', '99999', '--plain', '--seed', '7']);
  assert.equal(r.status, 0);
  assert.equal(frameCount(r.stdout), 2, 'a wild --every must not swallow the frames');
});

test('--snapshot 500 --every 25 prints all 500 frames, not just the 400 that fit the old budget', () => {
  const r = run(['--snapshot', '500', '--every', '25', '--plain', '--seed', '7']);
  assert.equal(r.status, 0);
  assert.equal(frameCount(r.stdout), 500);
});

test('a huge piped snapshot run prints every frame instead of losing its tail', () => {
  // process.exit() used to truncate buffered stdout when piped: this
  // printed a random 1253–5482 of 9999 frames. 20000 asks for more than
  // the 9999-frame cap, so all 9999 must arrive.
  const r = run(['--snapshot', '20000', '--every', '25', '--plain', '--seed', '7']);
  assert.equal(r.status, 0);
  assert.equal(frameCount(r.stdout), 9999, 'piped output must not be truncated by process.exit()');
});

test('--snapshot abc falls back to the default 8 frames instead of printing nothing', () => {
  const r = run(['--snapshot', 'abc', '--plain', '--seed', '7']);
  assert.equal(r.status, 0, 'garbage --snapshot must still exit 0');
  assert.equal(frameCount(r.stdout), 8, 'expected the default 8 frames');
});

test('--snapshot 0 falls back to the default instead of printing nothing', () => {
  const r = run(['--snapshot', '0', '--plain', '--seed', '7']);
  assert.equal(r.status, 0);
  assert.equal(frameCount(r.stdout), 8);
});

test('--every 0 falls back to the default interval', () => {
  const r = run(['--snapshot', '2', '--every', '0', '--plain', '--seed', '7']);
  assert.equal(r.status, 0);
  assert.equal(frameCount(r.stdout), 2, 'both requested frames must still print');
});

test('fractional --snapshot floors, fractional --every below 1 falls back', () => {
  // positiveInt() floors before validating, so 2.9 frames means 2 —
  // but 0.5 floors to 0, which is not positive, so --every falls back
  // to the 25-tick default instead of printing every tick (or none).
  // Neither edge was pinned; a refactor to round() would change both.
  const frac = run(['--snapshot', '2.9', '--plain', '--seed', '7']);
  assert.equal(frac.status, 0);
  assert.equal(frameCount(frac.stdout), 2, '--snapshot 2.9 must floor to 2 frames');
  const sub = run(['--snapshot', '2', '--every', '0.5', '--plain', '--seed', '7']);
  assert.equal(sub.status, 0);
  const ticks = sub.stdout.split('\n')
    .filter((l) => l.startsWith('--- frame'))
    .map((l) => Number(l.split(' ')[2]));
  assert.deepEqual(ticks, [25, 50], '--every 0.5 must fall back to the 25-tick default');
});

test('snapshot runs are deterministic for a fixed seed', () => {
  const a = run(['--snapshot', '3', '--plain', '--seed', '7']);
  const b = run(['--snapshot', '3', '--plain', '--seed', '7']);
  assert.equal(a.status, 0);
  assert.equal(a.stdout, b.stdout, 'same seed must render byte-identical frames');
});

test('--help exits 0 and names the game', () => {
  const r = run(['--help']);
  assert.equal(r.status, 0);
  assert.ok(r.stdout.includes('Clawd Runner'), 'help should name the game');
});

test('interactive mode without a TTY exits 1 with a clear message', () => {
  const r = run([]);
  assert.equal(r.status, 1, 'piped stdin/stdout is not a terminal');
  assert.ok(r.stderr.includes('needs a real terminal'), 'should explain why it refused');
});

test('a saved hi displays in the HUD instead of starting at 0', () => {
  // The poisoned-hi test pins the fallback; nothing pinned the happy
  // path — a real saved best actually reaching the HUD.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clawd-hi-'));
  try {
    fs.writeFileSync(path.join(home, '.claude-minigame.json'), '{"hi": 123}');
    const r = run(['--snapshot', '1', '--every', '1', '--plain', '--seed', '7'], { HOME: home });
    assert.equal(r.status, 0);
    assert.ok(r.stdout.includes('HI 00123'), 'a saved hi of 123 must show as HI 00123');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('malformed hi JSON and a missing hi file both fall back to 0', () => {
  // loadHi() catches JSON.parse failures and read failures; the bad-value
  // cases were covered, but a truncated file or a first run (no file at
  // all) took the same catch path with no test on it.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clawd-hi-'));
  try {
    fs.writeFileSync(path.join(home, '.claude-minigame.json'), '{"hi": ');
    const bad = run(['--snapshot', '1', '--every', '1', '--plain', '--seed', '7'], { HOME: home });
    assert.equal(bad.status, 0);
    assert.ok(bad.stdout.includes('HI 00000'), 'malformed hi JSON must fall back to HI 00000');
    fs.rmSync(path.join(home, '.claude-minigame.json'));
    const missing = run(['--snapshot', '1', '--every', '1', '--plain', '--seed', '7'], { HOME: home });
    assert.equal(missing.status, 0);
    assert.ok(missing.stdout.includes('HI 00000'), 'a missing hi file must fall back to HI 00000');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('legacy `run` form still reaches snapshot mode', () => {
  const r = run(['run', '--snapshot', '2', '--plain', '--seed', '7']);
  assert.equal(r.status, 0, 'the legacy `clawd run` spelling must not fall through to interactive mode');
  assert.equal(frameCount(r.stdout), 2);
});

test('a garbage --seed falls back to a random run, not a fixed one', () => {
  // Number('abc') is NaN, which mulberry32 coerces to one fixed stream:
  // every typo'd --seed used to play the identical deterministic game.
  // A non-finite seed must fall back to the random default, so two
  // garbage-seed runs differ (40 frames makes a collision negligible).
  const a = run(['--seed', 'abc', '--snapshot', '40', '--every', '25', '--plain']);
  const b = run(['--seed', 'abc', '--snapshot', '40', '--every', '25', '--plain']);
  assert.equal(a.status, 0);
  assert.equal(frameCount(a.stdout), 40, 'a garbage seed must still print the requested frames');
  assert.notEqual(a.stdout, b.stdout, 'a garbage seed must not pin a deterministic run');
});

test('snapshot without --plain carries ANSI escapes', () => {
  // Color-by-default was only asserted at the Engine level; nothing
  // checked the CLI actually emits color when --plain is absent.
  const r = run(['--snapshot', '1', '--seed', '7']);
  assert.equal(r.status, 0);
  assert.ok(r.stdout.includes('\x1b['), 'default snapshot output must carry ANSI codes');
});

test('NO_COLOR and TERM=dumb turn snapshot color off without --plain', () => {
  // Degraded-terminal signals: NO_COLOR (any value) and TERM=dumb must
  // suppress color the same way --plain does, or a terminal that cannot
  // do truecolor gets escape soup with no way to opt out.
  for (const env of [{ NO_COLOR: '1' }, { NO_COLOR: '' }, { TERM: 'dumb' }]) {
    const r = run(['--snapshot', '1', '--seed', '7'], env);
    assert.equal(r.status, 0);
    assert.ok(!r.stdout.includes('\x1b['), `env ${JSON.stringify(env)} must produce plain frames`);
  }
});

test('a clawd:// protocol arg is ignored', () => {
  // The protocol launcher can pass `clawd://play` as an argument; the
  // filter must drop it instead of letting it confuse flag parsing.
  const r = run(['clawd://play', '--snapshot', '2', '--plain', '--seed', '7']);
  assert.equal(r.status, 0);
  assert.equal(frameCount(r.stdout), 2);
});

test('-h exits 0 and names the game', () => {
  const r = run(['-h']);
  assert.equal(r.status, 0);
  assert.ok(r.stdout.includes('Clawd Runner'), 'short help should name the game');
});

test('an unknown --skin stays the crab', () => {
  const r = run(['--snapshot', '1', '--plain', '--seed', '7', '--skin=banana']);
  assert.equal(r.status, 0);
  assert.ok(!r.stdout.includes('▟'), 'an unknown skin must fall back to the crab, not crash');
  // 'constructor' is an inherited Object.prototype member, not a skin:
  // the registry lookup used to return it as the sprite and the
  // renderer crashed. It must render exactly like the default.
  const proto = run(['--snapshot', '1', '--plain', '--seed', '7', '--skin=constructor']);
  const dflt = run(['--snapshot', '1', '--plain', '--seed', '7']);
  assert.equal(proto.status, 0, '--skin=constructor must not crash');
  assert.equal(proto.stdout, dflt.stdout, '--skin=constructor must render the default crab');
});

// --- interactive-mode tests under a real pty ---------------------------------
// `script` (util-linux) gives the game a pty, so signals and keypresses can
// be exercised the way a real terminal delivers them. If `script` is absent
// (or its flags differ, e.g. BSD script), these tests skip instead of failing.
const hasScript = (() => {
  try {
    return spawnSync('script', ['-qec', 'true', '/dev/null'], { encoding: 'utf8' }).status === 0;
  } catch { return false; }
})();

async function waitFor(fn, ms = 10000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

async function testAsync(name, fn) {
  await fn();
  console.log('  ok - ' + name);
  passed++;
}

// Run the game in the foreground under `script`, with the game pid written
// to a file: `exec` makes node take over the shell's pid, so the file holds
// the game's pid. (A backgrounded game would lose its tty stdin — sh
// redirects a background job's stdin from /dev/null — so no `&` + `wait`.)
async function runPty({ setup = '', env = {}, args = '', act }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawd-pty-'));
  const pidFile = path.join(dir, 'pid');
  const child = spawn('script', ['-qec', `${setup}echo $$ > ${pidFile}; exec node ${CLI} ${args}`, '/dev/null'], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } });
  let out = '';
  child.stdout.on('data', (d) => { out += d.toString('utf8'); });
  child.stderr.on('data', (d) => { out += d.toString('utf8'); });
  try {
    const started = await waitFor(() => out.includes('\x1b[?1049h') && fs.existsSync(pidFile));
    assert.ok(started, 'the game must enter the alt screen under the pty');
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    await act(child, pid);
    const exited = await waitFor(() => child.exitCode !== null || child.signalCode !== null, 5000);
    assert.ok(exited, 'the game must exit after the action');
    return { status: child.exitCode, signal: child.signalCode, out };
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (hasScript) {
  await testAsync('Ctrl+\\ (SIGQUIT) restores the terminal instead of stranding it', async () => {
    const r = await runPty({ act: async (child, pid) => { process.kill(pid, 'SIGQUIT'); } });
    assert.equal(r.status, 0, 'SIGQUIT must exit cleanly, not 131 by default disposition');
    assert.ok(r.out.includes('\x1b[?1049l'), 'cleanup must leave the alt screen on SIGQUIT');
  });

  await testAsync('Ctrl+Z suspends the game and SIGCONT resumes it', async () => {
    // Raw mode swallows the Ctrl+Z byte (no SIGTSTP from the driver), so
    // the game must stop itself — and `fg` must bring it back on the alt
    // screen instead of leaving the shell staring at a dead game. The
    // stopped state itself (T in /proc) cannot be asserted here: under
    // `script` in this environment even `sleep` never stops on SIGTSTP,
    // so the stop is not observable — what is observable, and pinned,
    // is the game's side of the contract: Ctrl+Z restores the terminal
    // (alt screen off) and SIGCONT re-enters it (alt screen on again),
    // the interval stays silent while suspended (no frames painted onto
    // the main screen where the process never stopped), and the game
    // still quits cleanly afterwards. The kernel side is
    // plain job control: a backgrounded node stops on self-SIGTSTP.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawd-pty-'));
    const pidFile = path.join(dir, 'pid');
    const child = spawn('script', ['-qec', `echo $$ > ${pidFile}; exec node ${CLI}`, '/dev/null'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { out += d.toString('utf8'); });
    try {
      const started = await waitFor(() => out.includes('\x1b[?1049h') && fs.existsSync(pidFile));
      assert.ok(started, 'the game must enter the alt screen under the pty');
      const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      const altOnCount = () => (out.match(/\x1b\[\?1049h/g) || []).length;
      const syncMarkers = () => (out.match(/\x1b\[\?2026h/g) || []).length;
      child.stdin.write(' '); // start the run, so frames are actually flowing
      await waitFor(() => syncMarkers() > 3, 5000);
      child.stdin.write('\x1a'); // Ctrl+Z
      const suspended = await waitFor(() => out.includes('\x1b[?1049l'), 5000);
      assert.ok(suspended, 'Ctrl+Z must restore the terminal (leave the alt screen)');
      // Where SIGTSTP never stops the process (this sandbox: even `sleep`
      // keeps running), the game used to keep painting 60-wide frames
      // onto the main screen in cooked mode — 50 sync-frame markers in
      // 1.3s — while the shell never got the terminal back. While
      // suspended the interval must stay silent until SIGCONT.
      const frozen = syncMarkers();
      await new Promise((r) => setTimeout(r, 600));
      assert.equal(syncMarkers(), frozen, 'no frames may be emitted while suspended');
      process.kill(pid, 'SIGCONT');
      const resumed = await waitFor(() => altOnCount() >= 2, 5000);
      assert.ok(resumed, 'SIGCONT must re-enter the alt screen');
      child.stdin.write('q');
      const exited = await waitFor(() => child.exitCode !== null, 5000);
      assert.ok(exited, 'the game must still quit cleanly after a suspend/resume cycle');
      assert.equal(child.exitCode, 0);
      assert.ok(out.includes('thanks for playing'), 'quit must print the goodbye line');
      assert.ok(out.includes('\x1b[?1049l'), 'cleanup must leave the alt screen');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await testAsync('Q quits cleanly under a pty at 100x30', async () => {
    const r = await runPty({
      setup: 'stty cols 100 rows 30; ',
      act: async (child) => { child.stdin.write('q'); },
    });
    assert.equal(r.status, 0, 'Q must exit 0 under the pty');
    assert.ok(r.out.includes('thanks for playing'), 'quit must print the goodbye line');
    assert.ok(r.out.includes('\x1b[?1049l'), 'cleanup must leave the alt screen on quit');
  });

  await testAsync('Ctrl+D quits cleanly under a pty', async () => {
    // Raw mode delivers Ctrl+D as the 0x04 byte, not EOF; it was
    // ignored until Dec 26, leaving no keyboard way out. Unit-covered
    // in input.test — this pins the whole path: byte -> quit ->
    // cleanup -> goodbye, under a real pty like Q above.
    const r = await runPty({
      setup: 'stty cols 100 rows 30; ',
      act: async (child) => { child.stdin.write('\x04'); },
    });
    assert.equal(r.status, 0, 'Ctrl+D must exit 0 under the pty');
    assert.ok(r.out.includes('thanks for playing'), 'quit must print the goodbye line');
    assert.ok(r.out.includes('\x1b[?1049l'), 'cleanup must leave the alt screen on quit');
  });

  await testAsync('focus-out auto-pauses a run and focus-in resumes it', async () => {
    // DEC 1004 focus reporting: alt-tabbing away mid-run used to leave
    // the crab running blind until it died. CSI O must pause (PAUSED on
    // screen, frames stop), CSI I must resume only that auto-pause, and
    // quitting must hand focus reporting back (?1004l) with the screen.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawd-pty-'));
    const pidFile = path.join(dir, 'pid');
    const child = spawn('script', ['-qec', `echo $$ > ${pidFile}; exec node ${CLI}`, '/dev/null'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { out += d.toString('utf8'); });
    try {
      const started = await waitFor(() => out.includes('\x1b[?1049h') && fs.existsSync(pidFile));
      assert.ok(started, 'the game must enter the alt screen under the pty');
      assert.ok(out.includes('\x1b[?1004h'), 'startup must enable focus reporting');
      const syncMarkers = () => (out.match(/\x1b\[\?2026h/g) || []).length;
      child.stdin.write(' '); // start the run, so frames are actually flowing
      await waitFor(() => syncMarkers() > 3, 5000);
      child.stdin.write('\x1b[O'); // focus out
      const paused = await waitFor(() => strip(out).includes('P A U S E D'), 5000);
      assert.ok(paused, 'focus-out must show the PAUSED screen');
      const frozen = syncMarkers();
      await new Promise((r) => setTimeout(r, 400));
      assert.equal(syncMarkers(), frozen, 'no frames may be emitted while focus-paused');
      child.stdin.write('\x1b[I'); // focus in: resumes the auto-pause
      const resumed = await waitFor(() => syncMarkers() > frozen, 5000);
      assert.ok(resumed, 'focus-in must resume a focus-paused run');
      child.stdin.write('q');
      const exited = await waitFor(() => child.exitCode !== null, 5000);
      assert.ok(exited, 'the game must still quit cleanly after a focus cycle');
      assert.equal(child.exitCode, 0);
      assert.ok(out.includes('\x1b[?1004l'), 'cleanup must disable focus reporting');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await testAsync('focus-in must not undo a manual pause made after an auto-pause', async () => {
    // The auto-pause ownership flag used to outlive manual control:
    // focus-out auto-pauses, R restarts, P pauses by hand — then the
    // focus-in "resumed" the stale auto-pause and unpaused the manual
    // one. P/R must clear the guards' ownership.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawd-pty-'));
    const pidFile = path.join(dir, 'pid');
    const child = spawn('script', ['-qec', `echo $$ > ${pidFile}; exec node ${CLI}`, '/dev/null'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { out += d.toString('utf8'); });
    try {
      const started = await waitFor(() => out.includes('\x1b[?1049h') && fs.existsSync(pidFile));
      assert.ok(started, 'the game must enter the alt screen under the pty');
      const syncMarkers = () => (out.match(/\x1b\[\?2026h/g) || []).length;
      child.stdin.write(' '); // start the run
      await waitFor(() => syncMarkers() > 3, 5000);
      child.stdin.write('\x1b[O'); // focus out: auto-pause
      const paused = await waitFor(() => strip(out).includes('P A U S E D'), 5000);
      assert.ok(paused, 'focus-out must auto-pause');
      child.stdin.write('r'); // restart by hand
      await new Promise((r) => setTimeout(r, 300));
      child.stdin.write('p'); // manual pause
      await new Promise((r) => setTimeout(r, 400));
      const frozen = syncMarkers();
      child.stdin.write('\x1b[I'); // focus in: must not undo the manual pause
      await new Promise((r) => setTimeout(r, 500));
      assert.equal(syncMarkers(), frozen, 'focus-in must not unpause a manual pause');
      child.stdin.write('p'); // manual resume still works
      const resumed = await waitFor(() => syncMarkers() > frozen, 5000);
      assert.ok(resumed, 'P must still resume the manual pause');
      child.stdin.write('q');
      const exited = await waitFor(() => child.exitCode !== null, 5000);
      assert.ok(exited, 'the game must still quit cleanly');
      assert.equal(child.exitCode, 0);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await testAsync('kitty CSI 27u (ESC) quits, and the keyboard mode is popped', async () => {
    // Startup pushes the kitty disambiguate flag (CSI >1u); a supporting
    // terminal then sends ESC as CSI 27u, which must quit like the legacy
    // byte did, and cleanup must pop the mode (CSI <u) before leaving
    // the alt screen so the shell does not inherit CSI-u encoding.
    const r = await runPty({ act: async (child) => { child.stdin.write('\x1b[27u'); } });
    assert.equal(r.status, 0, 'CSI 27u must exit 0 under the pty');
    assert.ok(r.out.includes('\x1b[>1u'), 'startup must push the kitty keyboard flag');
    assert.ok(r.out.includes('thanks for playing'), 'quit must print the goodbye line');
    assert.ok(r.out.indexOf('\x1b[<u') !== -1
      && r.out.indexOf('\x1b[<u') < r.out.lastIndexOf('\x1b[?1049l'),
    'cleanup must pop the kitty keyboard mode before leaving the alt screen');
  });

  await testAsync('SIGTERM restores the terminal instead of stranding it', async () => {
    // SIGTERM/SIGHUP bypass the normal exit path like SIGQUIT did; only
    // the SIGQUIT handler was pinned, so a plain `kill` could still leave
    // the shell in raw mode on the alt screen.
    const r = await runPty({ act: async (child, pid) => { process.kill(pid, 'SIGTERM'); } });
    assert.equal(r.status, 0, 'SIGTERM must exit cleanly, not by default disposition');
    assert.ok(r.out.includes('\x1b[?1049l'), 'cleanup must leave the alt screen on SIGTERM');
  });

  await testAsync('SIGHUP restores the terminal instead of stranding it', async () => {
    const r = await runPty({ act: async (child, pid) => { process.kill(pid, 'SIGHUP'); } });
    assert.equal(r.status, 0, 'SIGHUP must exit cleanly, not by default disposition');
    assert.ok(r.out.includes('\x1b[?1049l'), 'cleanup must leave the alt screen on SIGHUP');
  });

  await testAsync('a real terminal resize clears and redraws instead of dying', async () => {
    // The resize handler was entirely untested: Node only emits 'resize'
    // when the size actually changes, so a bare SIGWINCH proves nothing —
    // change the pty size for real via stty on the game's pty slave (found
    // through /proc), which also delivers SIGWINCH to the game. The clear
    // escape (\x1b[2J) appears once at startup inside altScreenOn, so a
    // resize must bring the count to 2, and the game must keep running.
    if (!fs.existsSync('/proc/self/fd')) { console.log('  -- skipped: no /proc to find the pty'); return; }
    const countClear = (s) => (s.match(/\x1b\[2J/g) || []).length;
    const r = await runPty({
      act: async (child, pid) => {
        const pts = fs.readlinkSync(`/proc/${pid}/fd/0`);
        spawnSync('sh', ['-c', `stty cols 80 rows 24 < ${pts}`], { encoding: 'utf8' });
        await new Promise((r) => setTimeout(r, 400));
        child.stdin.write('q');
      },
    });
    assert.equal(r.status, 0, 'the game must survive a resize and quit cleanly');
    assert.ok(r.out.includes('thanks for playing'), 'quit must print the goodbye line after a resize');
    assert.ok(countClear(r.out) >= 2, `a resize must emit a second clear (saw ${countClear(r.out)})`);
  });

  await testAsync('a paused game redraws after a resize instead of staying blank', async () => {
    // The interval skips composing static (paused/title) frames once one
    // is on screen — but a resize clears the screen and resets lastFrame,
    // so the paused frame must be re-emitted. Counting 'P A U S E D'
    // emissions pins that: one before the resize, one after. Without the
    // re-render the screen would stay cleared until unpause. The text is
    // counted on escape-stripped output: the color state machine wraps
    // every letter in its own escape, so the literal never appears raw.
    if (!fs.existsSync('/proc/self/fd')) { console.log('  -- skipped: no /proc to find the pty'); return; }
    const countPaused = (s) => (strip(s).match(/P A U S E D/g) || []).length;
    const r = await runPty({
      act: async (child, pid) => {
        child.stdin.write(' '); // start the run
        await new Promise((r) => setTimeout(r, 300));
        child.stdin.write('p'); // pause
        await new Promise((r) => setTimeout(r, 500));
        const pts = fs.readlinkSync(`/proc/${pid}/fd/0`);
        spawnSync('sh', ['-c', `stty cols 80 rows 24 < ${pts}`], { encoding: 'utf8' });
        await new Promise((r) => setTimeout(r, 500));
        child.stdin.write('q');
      },
    });
    assert.equal(r.status, 0, 'the game must survive a resize while paused and quit cleanly');
    assert.ok(r.out.includes('thanks for playing'), 'quit must print the goodbye line');
    assert.ok(countPaused(r.out) >= 2, `a resize while paused must re-emit the paused frame (saw ${countPaused(r.out)})`);
  });

  await testAsync('shrinking below the minimum freezes the game and warns instead of wrapping frames', async () => {
    // Nov 19 follow-up: a mid-game shrink used to keep rendering 60-wide
    // frames into a smaller terminal, wrapping every line into garbage
    // while the crab kept running blind. Now the sim freezes, one short
    // line replaces the frame, and growing back resumes the run. The line
    // must appear exactly once — the interval stays silent while small,
    // or it would flood the screen 40x/s.
    if (!fs.existsSync('/proc/self/fd')) { console.log('  -- skipped: no /proc to find the pty'); return; }
    const r = await runPty({
      act: async (child, pid) => {
        child.stdin.write(' '); // start the run
        await new Promise((r) => setTimeout(r, 300));
        const pts = fs.readlinkSync(`/proc/${pid}/fd/0`);
        spawnSync('sh', ['-c', `stty cols 40 rows 10 < ${pts}`], { encoding: 'utf8' });
        await new Promise((r) => setTimeout(r, 500));
        spawnSync('sh', ['-c', `stty cols 80 rows 24 < ${pts}`], { encoding: 'utf8' });
        await new Promise((r) => setTimeout(r, 500));
        child.stdin.write('q');
      },
    });
    assert.equal(r.status, 0, 'the game must survive a shrink and regrow and quit cleanly');
    assert.ok(r.out.includes('thanks for playing'), 'quit must print the goodbye line after regrowing');
    const warnings = (r.out.match(/too small/g) || []).length;
    assert.equal(warnings, 1, `the too-small line must be written once on the transition (saw ${warnings})`);
  });

  await testAsync('shrinking during Ctrl+Z freezes on resume instead of wrapping frames', async () => {
    // Resize events while suspended are dropped (painting would wipe the
    // shell's screen), and SIGCONT never re-read the size — so a terminal
    // shrunk during Ctrl+Z came back rendering full frames into the
    // too-small window, crab running blind. Resume must re-apply the
    // size: too-small line, no frames, regrow resumes.
    if (!fs.existsSync('/proc/self/fd')) { console.log('  -- skipped: no /proc to find the pty'); return; }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawd-pty-'));
    const pidFile = path.join(dir, 'pid');
    const child = spawn('script', ['-qec', `stty cols 100 rows 30; echo $$ > ${pidFile}; exec node ${CLI}`, '/dev/null'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { out += d.toString('utf8'); });
    try {
      const started = await waitFor(() => out.includes('\x1b[?1049h') && fs.existsSync(pidFile));
      assert.ok(started, 'the game must enter the alt screen under the pty');
      const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      const pts = fs.readlinkSync(`/proc/${pid}/fd/0`);
      const syncMarkers = () => (out.match(/\x1b\[\?2026h/g) || []).length;
      child.stdin.write(' '); // start the run
      await waitFor(() => syncMarkers() > 3, 5000);
      child.stdin.write('\x1a'); // Ctrl+Z
      const suspended = await waitFor(() => out.includes('\x1b[?1049l'), 5000);
      assert.ok(suspended, 'Ctrl+Z must restore the terminal');
      spawnSync('sh', ['-c', `stty cols 40 rows 10 < ${pts}`], { encoding: 'utf8' });
      await new Promise((r) => setTimeout(r, 300)); // let the dropped resize event land
      process.kill(pid, 'SIGCONT');
      const warned = await waitFor(() => out.includes('too small'), 5000);
      assert.ok(warned, 'resuming into a too-small terminal must show the warning, not frames');
      const frozen = syncMarkers();
      await new Promise((r) => setTimeout(r, 500));
      assert.equal(syncMarkers(), frozen, 'no frames may be emitted while too small after resume');
      spawnSync('sh', ['-c', `stty cols 80 rows 24 < ${pts}`], { encoding: 'utf8' });
      const resumed = await waitFor(() => syncMarkers() > frozen, 5000);
      assert.ok(resumed, 'regrowing after resume must restart the frames');
      child.stdin.write('q');
      const exited = await waitFor(() => child.exitCode !== null, 5000);
      assert.ok(exited, 'the game must still quit cleanly');
      assert.equal(child.exitCode, 0);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await testAsync('pressing P while too small must not unfreeze the sim', async () => {
    // The too-small return used to sit after tick(), so it only skipped the
    // render: P toggled the shrink handler's pause flag off and the crab kept
    // running blind behind the warning line. The score pins it: frozen means
    // the score after regrow is the score from before the shrink (within one
    // tick of regrow jitter); running means it climbs several points in 2s.
    if (!fs.existsSync('/proc/self/fd')) { console.log('  -- skipped: no /proc to find the pty'); return; }
    const lastScore = (s) => {
      const m = [...strip(s).matchAll(/HI 0*(\d+)  0*(\d+)/g)];
      return m.length ? Number(m[m.length - 1][2]) : null;
    };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawd-pty-'));
    const pidFile = path.join(dir, 'pid');
    const child = spawn('script', ['-qec', `stty cols 100 rows 30; echo $$ > ${pidFile}; exec node ${CLI}`, '/dev/null'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { out += d.toString('utf8'); });
    try {
      const started = await waitFor(() => out.includes('\x1b[?1049h') && fs.existsSync(pidFile));
      assert.ok(started, 'the game must enter the alt screen under the pty');
      const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      const pts = fs.readlinkSync(`/proc/${pid}/fd/0`);
      child.stdin.write(' '); // start the run
      await new Promise((r) => setTimeout(r, 1500)); // bank a score
      const before = lastScore(out);
      assert.ok(before !== null && before > 0, 'a score must be banked before the shrink');
      spawnSync('sh', ['-c', `stty cols 40 rows 10 < ${pts}`], { encoding: 'utf8' });
      const warned = await waitFor(() => out.includes('too small'), 5000);
      assert.ok(warned, 'the too-small line must appear');
      child.stdin.write('p'); // P while too small — must not unfreeze the sim
      await new Promise((r) => setTimeout(r, 2000));
      spawnSync('sh', ['-c', `stty cols 100 rows 30 < ${pts}`], { encoding: 'utf8' });
      // Short wait: the regrown game runs again at once, so a long wait
      // would bank real points and blur the comparison — 150ms is ~6 ticks,
      // enough for a frame to land but at most one point of score.
      await new Promise((r) => setTimeout(r, 150));
      const after = lastScore(out);
      assert.ok(after !== null, 'a score must be visible after regrow');
      assert.ok(after - before <= 1, `the sim must stay frozen while too small (score ${before} -> ${after})`);
      child.stdin.write('q');
      const exited = await waitFor(() => child.exitCode !== null, 5000);
      assert.ok(exited, 'the game must still quit cleanly after a shrink/P/regrow cycle');
      assert.equal(child.exitCode, 0);
      assert.ok(out.includes('thanks for playing'), 'quit must print the goodbye line');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await testAsync('--plain turns interactive color off, not just snapshot color', async () => {
    // --plain used to be wired only into snapshot mode: interactive play
    // ignored it and always emitted truecolor. The alt-screen/title
    // escapes still appear; the frame color escapes must not.
    const r = await runPty({
      setup: 'stty cols 100 rows 30; ',
      args: '--plain',
      act: async (child) => {
        child.stdin.write(' '); // start the run so colored sprites would draw
        await new Promise((r) => setTimeout(r, 500));
        child.stdin.write('q');
      },
    });
    assert.equal(r.status, 0, 'Q must exit 0 in --plain mode');
    assert.ok(!r.out.includes('38;2'), '--plain frames must carry no truecolor escapes');
    assert.ok(r.out.includes('thanks for playing'), 'quit must print the goodbye line');
  });

  await testAsync('the exact 61x16 minimum starts the game', async () => {
    // The refusal check is `< 61` / `< 16`, so 61x16 is the smallest
    // accepted size — one column or row less must refuse (see below), and
    // this exact size must not.
    const r = await runPty({
      setup: 'stty cols 61 rows 16; ',
      act: async (child) => { child.stdin.write('q'); },
    });
    assert.equal(r.status, 0, '61x16 is the documented minimum and must start');
    assert.ok(r.out.includes('thanks for playing'), 'quit must print the goodbye line');
    assert.ok(r.out.includes('\x1b[?1049l'), 'cleanup must leave the alt screen');
  });

  await testAsync('quitting after a run saves the beaten hi to disk', async () => {
    // loadHi() is pinned from the read side, but the other direction —
    // saveHi()/saveIfBeaten() writing the file on quit — had no test at
    // all: a broken write would silently lose every best score.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clawd-hi-save-'));
    try {
      const r = await runPty({
        setup: 'stty cols 100 rows 30; ',
        env: { HOME: home },
        act: async (child) => {
          child.stdin.write(' '); // start the run
          await new Promise((r) => setTimeout(r, 2000)); // bank a score
          child.stdin.write('q');
        },
      });
      assert.equal(r.status, 0, 'Q must exit 0');
      assert.ok(r.out.includes('thanks for playing'), 'quit must print the goodbye line');
      const saved = JSON.parse(fs.readFileSync(path.join(home, '.claude-minigame.json'), 'utf8'));
      assert.ok(saved.hi > 0, `quitting must persist the beaten hi (saw ${JSON.stringify(saved)})`);
      assert.ok(!fs.existsSync(path.join(home, '.claude-minigame.json.tmp')),
        'the atomic save must not leave its temp file behind');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  await testAsync('an unwritable HOME must not break quitting', async () => {
    // The happy path above pins the write; this pins the swallow: when
    // the hi file can't be written, saveHi() must fail silently and the
    // game must still quit cleanly — a lost best score, not a crash. A
    // nonexistent HOME is used instead of a read-only dir because the
    // tests run as root, and root writes through permission bits.
    const home = path.join(os.tmpdir(), 'clawd-hi-missing-' + Date.now());
    assert.ok(!fs.existsSync(home), 'the probe HOME must not exist');
    const r = await runPty({
      setup: 'stty cols 100 rows 30; ',
      env: { HOME: home },
      act: async (child) => {
        child.stdin.write(' '); // start the run
        await new Promise((r) => setTimeout(r, 2000)); // bank a score
        child.stdin.write('q');
      },
    });
    assert.equal(r.status, 0, 'Q must exit 0 even when the hi cannot be saved');
    assert.ok(r.out.includes('thanks for playing'), 'quit must print the goodbye line');
    assert.ok(!r.out.includes('Error'), 'no stack trace may leak: ' + r.out.slice(0, 200));
    assert.ok(!fs.existsSync(path.join(home, '.claude-minigame.json')), 'no hi file may appear in a missing HOME');
  });
} else {
  console.log('  -- pty tests skipped: `script` unavailable');
}

await testAsync('a snapshot piped to a closed reader exits 0 with no stack trace', async () => {
  const child = spawn(process.execPath, [CLI, '--snapshot', '9999', '--every', '1', '--plain', '--seed', '7'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.on('data', (d) => { err += d.toString('utf8'); });
  // Close the read end as soon as output starts flowing: the next
  // writeSync must hit EPIPE instead of blocking forever on a dead pipe.
  child.stdout.once('data', () => { child.stdout.destroy(); });
  const exited = await waitFor(() => child.exitCode !== null || child.signalCode !== null, 10000);
  assert.ok(exited, 'the snapshot run must exit after its pipe closes');
  assert.equal(child.exitCode, 0, 'a closed pipe must exit 0, not crash with EPIPE');
  assert.ok(!err.includes('Error'), 'no stack trace may leak to stderr: ' + err.slice(0, 200));
  if (child.exitCode === null) child.kill('SIGKILL');
});

test('a snapshot write error that is not EPIPE surfaces instead of exiting 0', () => {
  // The closed-pipe case above exits 0 quietly, but only EPIPE gets that
  // treatment: any other write failure (disk full, I/O error) must throw,
  // or a snapshot redirected to a full disk would report success having
  // written nothing. /dev/full fails every write with ENOSPC.
  if (!fs.existsSync('/dev/full')) { console.log('  -- skipped: /dev/full unavailable'); return; }
  const fd = fs.openSync('/dev/full', 'w');
  try {
    const r = spawnSync(process.execPath, [CLI, '--snapshot', '2', '--plain', '--seed', '7'],
      { encoding: 'utf8', stdio: ['ignore', fd, 'pipe'] });
    assert.notEqual(r.status, 0, 'ENOSPC must not exit 0 like a closed pipe does');
    assert.ok(r.stderr.includes('ENOSPC'), 'the real write error must surface: ' + r.stderr.slice(0, 200));
  } finally {
    fs.closeSync(fd);
  }
});

test('a terminal smaller than 61x16 is refused with a clear message', () => {
  if (!hasScript) { console.log('  -- skipped: `script` unavailable'); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawd-small-'));
  const transcript = path.join(dir, 'typescript');
  try {
    const r = spawnSync('script', ['-qec', `stty cols 40 rows 10; node ${CLI}`, transcript], { encoding: 'utf8' });
    assert.equal(r.status, 1, 'a 40x10 terminal must exit 1, not start a wrapped mess');
    const text = fs.readFileSync(transcript, 'utf8');
    assert.ok(text.includes('bigger terminal'), 'must explain the terminal is too small');
    assert.ok(text.includes('40x10'), 'must report the actual size');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a 60-column terminal is refused (one below the minimum)', () => {
  // Only the 40x10 case was pinned, so an off-by-one in the `< 61` check
  // could let a 60-wide terminal start and wrap every frame into garbage.
  if (!hasScript) { console.log('  -- skipped: `script` unavailable'); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawd-small-'));
  const transcript = path.join(dir, 'typescript');
  try {
    const r = spawnSync('script', ['-qec', `stty cols 60 rows 30; node ${CLI}`, transcript], { encoding: 'utf8' });
    assert.equal(r.status, 1, 'a 60x30 terminal must exit 1');
    const text = fs.readFileSync(transcript, 'utf8');
    assert.ok(text.includes('bigger terminal'), 'must explain the terminal is too small');
    assert.ok(text.includes('60x30'), 'must report the actual size');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a 15-row terminal is refused (one below the minimum)', () => {
  // Same boundary on the other axis: plenty of columns must not save a
  // terminal one row short of the 16-row minimum.
  if (!hasScript) { console.log('  -- skipped: `script` unavailable'); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawd-small-'));
  const transcript = path.join(dir, 'typescript');
  try {
    const r = spawnSync('script', ['-qec', `stty cols 100 rows 15; node ${CLI}`, transcript], { encoding: 'utf8' });
    assert.equal(r.status, 1, 'a 100x15 terminal must exit 1');
    const text = fs.readFileSync(transcript, 'utf8');
    assert.ok(text.includes('bigger terminal'), 'must explain the terminal is too small');
    assert.ok(text.includes('100x15'), 'must report the actual size');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

console.log(`\n${passed} tests passed 🖥️`);
