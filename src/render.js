// Clawd Runner renderer — turns Engine state into a frame string.
//
// The Engine owns the simulation only; everything that paints cells lives
// here: the grid buffers, the star cache, sprites, HUD, and screen shake.
// The renderer reads the engine it is given and never mutates it, so
// render() is pure given the engine's state.

import { COLORS, RESET } from './ansi.js';
import { FLYERS, CLOUDS, TITLE, SUBTITLE } from './sprites.js';
import { CRAB_X } from './util.js';

function hash2(x, y) {
  let h = (x * 374761393 + y * 668265263) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return (h ^ (h >>> 16)) >>> 0;
}

// Lattice values for the hill noise, memoized: the hill row re-hashes the
// same lattice points every frame — adjacent columns share them, and the
// row only slides ~0.012 * dist per frame — so the per-frame hill cost
// was 2 * W hash2 calls for values that almost never change. Keyed by the
// integer lattice index only (the value is a pure function of it), so the
// cache is safe to share across renderers. Capped and cleared rather than
// grown forever on very long runs; cleared values just recompute.
const _lattice = new Map();
function lattice(i) {
  let v = _lattice.get(i);
  if (v === undefined) {
    v = (hash2(i, 7) % 1000) / 1000;
    if (_lattice.size >= 8192) _lattice.clear();
    _lattice.set(i, v);
  }
  return v;
}

// One composed row -> string, with the color state machine (emit a color
// escape only when the key changes, reset at the end). Both flush paths in
// render() share it: the fast path passes the grid row straight through,
// the shake path passes a shifted copy built for that row.
function flushRow(chars, keys, color) {
  // Plain mode (--plain / NO_COLOR / TERM=dumb, and plain snapshots):
  // no escapes are ever emitted, so the row is exactly its chars joined
  // — the per-cell state machine below would build the same string one
  // concat at a time (~20% slower per row at W=119 in micro-benchmarks).
  if (!color) return chars.join('');
  let line = '', cur = '', curKey = null;
  for (let c = 0; c < chars.length; c++) {
    // Rows are long runs of one key (blank sky, the ground, a sprite), so
    // only look the escape up when the key actually changes: a COLORS
    // lookup per cell made flushing a mostly-blank row ~3.3µs at W=119,
    // the key check brings it to ~1.5µs.
    const key = keys[c];
    if (key !== curKey) {
      curKey = key;
      // An unknown color key (a typo in a sprite, a bad skin) used to leak
      // the literal string "undefined" into the frame: COLORS[key] is
      // undefined and `line += undefined` stringifies it, so the word
      // "undefined" printed across the crab's cells on every frame. Treat
      // an unknown key as uncolored instead — the cell still draws, just
      // plain — and compare escapes, not keys, so two different unknown
      // keys don't emit a RESET between them for nothing.
      const esc = COLORS[key] || '';
      if (esc !== cur) {
        line += cur ? RESET : '';
        line += esc;
        cur = esc;
      }
    }
    line += chars[c];
  }
  if (cur) line += RESET;
  return line;
}

export class Renderer {
  constructor() {
    // Buffers are (re)built lazily for the engine's size on the first
    // render after a resize, so Engine.resize() stays a pure sim concern.
    this.grid = null; // [H][W] chars
    this.col = null;  // [H][W] color keys
    // Blank-row templates _blank() slices fresh rows from, and the
    // scratch row pair the shake flush reuses — both sized to W when
    // the buffers are (re)built. Declared here so the constructor
    // documents the renderer's full state shape; they used to appear
    // only at their lazy-assignment sites.
    this._blankChars = null;
    this._blankKeys = null;
    this._shakeChars = null;
    this._shakeKeys = null;
    this._stars = null;
    this._ground = null; // cached pebble row: { W, dist, chars }
    // Row cache for the no-shake flush path (see renderRows): the snapshot
    // of the grid/col the cached strings were flushed from, plus the
    // strings themselves and the `color` flag they were built with.
    this._prevGrid = null;
    this._prevCol = null;
    this._rowCache = null;
    this._rowCacheColor = null;
    // Dirty-row tracking: which rows the previous frame's draw calls wrote
    // to, and which rows this frame's have written to so far. A row neither
    // frame touched is blank by construction (buffers start blank, every
    // write marks its row), so _blank() only re-blanks rows the last frame
    // touched and the flush only compares rows either frame touched —
    // blanking and comparing all H rows was ~half the frame cost at max
    // size (blanking alone 17µs of a ~47µs render at 119x29) for rows
    // that are mostly empty sky; tracking touched rows cuts the render
    // to ~27µs with byte-identical output.
    // _rowCacheFresh is false after a shake frame: its flush bypasses the
    // row cache, so the snapshot can lag the composed grid by a frame and
    // the next no-shake flush must compare every row again before the
    // untouched-row shortcut is safe.
    this._touched = null;    // previous frame's touched rows (null: blank all)
    this._curTouched = null; // this frame's, built up by the draw calls
    this._rowCacheFresh = false;
    this.g = null; // engine being rendered; set for the duration of render()
  }

  _ensureBuffers() {
    const { W, H } = this.g;
    if (!this.grid || this.grid.length !== H || this.grid[0].length !== W) {
      this.grid = Array.from({ length: H }, () => new Array(W).fill(' '));
      this.col = Array.from({ length: H }, () => new Array(W).fill(''));
      // Templates _blank() slices fresh rows from (see there).
      this._blankChars = new Array(W).fill(' ');
      this._blankKeys = new Array(W).fill('');
      // A resize rebuilds the buffers, so the row-cache snapshot (sized
      // for the old frame) is stale — drop it; the next render flushes
      // everything fresh.
      this._prevGrid = null;
      this._prevCol = null;
      this._rowCache = null;
      this._rowCacheColor = null;
      // The fresh buffers are blank and no row is known-untouched yet:
      // the next render blanks (and compares) everything, then tracking
      // takes over.
      this._touched = null;
      this._curTouched = new Array(H).fill(false);
      this._rowCacheFresh = false;
    }
  }

  // Erase last frame: only rows it touched can hold anything, the rest
  // are still blank from construction or an earlier blanking. A null
  // `prevTouched` (first frame, resize) blanks everything.
  _blank(prevTouched) {
    for (let r = 0; r < this.g.H; r++) {
      if (prevTouched && !prevTouched[r]) continue;
      // Slice a fresh blank row from the template instead of fill()ing
      // the old one in place: at W=119 two fills cost ~0.45µs a row
      // against ~0.16µs for two slices (fill takes a slow path for
      // string elements), and with ~15 rows touched a frame blanking
      // was the renderer's second-hottest function. Nothing holds a
      // row reference across frames — every draw call re-reads
      // this.grid[r] — so swapping the array is invisible outside.
      this.grid[r] = this._blankChars.slice();
      this.col[r] = this._blankKeys.slice();
    }
  }

  // Rotate the dirty-row sets at the end of a frame: this frame's touched
  // rows are what the next frame must blank; the old set is reused as the
  // next cur (or rebuilt when it is null / sized for an old frame). Both
  // flush paths end this way — the composed grid is real either way.
  _rotateTouched(prevTouched, curTouched) {
    this._touched = curTouched;
    this._curTouched = prevTouched && prevTouched.length === this.g.H
      ? prevTouched : new Array(this.g.H).fill(false);
  }

  // `accentKey`, when given, recolors '#' cells (the skin's `>_` prompt) and
  // paints them as solid blocks — lets one sprite carry two colors.
  _put(x, y, rows, colorKey, accentKey) {
    // Hoist the rounding and clip each sprite row to the grid up front:
    // Math.round(x) and both bounds checks used to run per cell, though
    // x never changes across a sprite and only the row ends can clip.
    const gx0 = Math.round(x);
    for (let r = 0; r < rows.length; r++) {
      const gy = y + r;
      if (gy < 0 || gy >= this.g.H) continue;
      const line = rows[r];
      const gridRow = this.grid[gy], colRow = this.col[gy];
      const i0 = Math.max(0, -gx0), i1 = Math.min(line.length, this.g.W - gx0);
      for (let i = i0; i < i1; i++) {
        const ch = line[i];
        if (ch === ' ') continue;
        const gx = gx0 + i;
        this._curTouched[gy] = true;
        if (ch === '.') { gridRow[gx] = ' '; colRow[gx] = ''; }
        else if (ch === '#' && accentKey) { gridRow[gx] = '█'; colRow[gx] = accentKey; }
        else { gridRow[gx] = ch; colRow[gx] = colorKey; }
      }
    }
  }

  _text(x, y, str, colorKey) {
    // Direct loop instead of _put(x, y, [str.replaceAll(' ', '.')]): the
    // HUD/help/title text is drawn every frame, and the old form paid a
    // string copy plus a one-element array per call (~0.45µs for the HUD
    // line) to reuse the sprite path. Semantics preserved: a space (or a
    // literal '.') paints an opaque blank over whatever is underneath,
    // every other char draws in colorKey, off-grid cells clip.
    if (y < 0 || y >= this.g.H) return;
    const gx0 = Math.round(x);
    const gridRow = this.grid[y], colRow = this.col[y];
    const i0 = Math.max(0, -gx0), i1 = Math.min(str.length, this.g.W - gx0);
    if (i0 >= i1) return;
    this._curTouched[y] = true;
    for (let i = i0; i < i1; i++) {
      const ch = str[i], gx = gx0 + i;
      if (ch === ' ' || ch === '.') { gridRow[gx] = ' '; colRow[gx] = ''; }
      else { gridRow[gx] = ch; colRow[gx] = colorKey; }
    }
  }

  _center(y, str, colorKey) {
    this._text(Math.floor((this.g.W - str.length) / 2), y, str, colorKey);
  }

  _drawStars() {
    const g = this.g;
    if (!g.night) return;
    const phase = g.nightPhase;
    // The star field depends only on the night phase and the grid size, so
    // cache it instead of re-hashing every sky cell on every frame (~2.5k
    // hash calls per frame at max size). Rebuilt when phase or size changes.
    const cache = this._stars;
    if (!cache || cache.phase !== phase || cache.W !== g.W || cache.H !== g.H) {
      const cells = [];
      for (let r = 1; r < g.groundRow - 6; r++) {
        for (let c = 0; c < g.W; c++) {
          const h = hash2(c + phase * 31, r);
          if (h % 47 === 0) cells.push([r, c, '·']);
          else if (h % 199 === 0) cells.push([r, c, '*']);
        }
      }
      this._stars = { phase, W: g.W, H: g.H, cells };
    }
    for (const [r, c, ch] of this._stars.cells) {
      this.grid[r][c] = ch; this.col[r][c] = 'S';
      this._curTouched[r] = true;
    }
  }

  // A subtle, slow-scrolling dune crest on the horizon — one row, well above
  // the crab so the busy block sprites never fight the background.
  _drawHills() {
    const g = this.g;
    // No row guard needed: resize() clamps H to 15..30, so groundRow - 6
    // is always >= 7 and this row is always on screen.
    const row = g.groundRow - 6;
    this._curTouched[row] = true;
    const blocks = ' ▁▂▃▄▅';
    const key = g.night ? 'S' : 'E';
    const gridRow = this.grid[row], colRow = this.col[row];
    // Smooth value noise in [0,1], inlined: x advances 0.11 per column,
    // so the lattice index only changes every ~9 columns — reusing the
    // two lattice values across a run drops 2 Map lookups per column to
    // 2 per run (the hill row was 5.4µs at W=119, now ~3.6µs). The x
    // expression keeps its original shape so the noise is bit-identical.
    let xi = null, a = 0, b = 0;
    for (let c = 0; c < g.W; c++) {
      const x = c * 0.11 + g.dist * 0.012 + 100;
      const i = Math.floor(x);
      if (i !== xi) { xi = i; a = lattice(i); b = lattice(i + 1); }
      const f = x - i, u = f * f * (3 - 2 * f);
      const n = a * (1 - u) + b * u;
      gridRow[c] = blocks[1 + Math.round(n * 4)];
      colRow[c] = key;
    }
  }

  _drawCelestial() {
    const g = this.g;
    const cx = Math.floor(g.W * 0.7);
    if (g.night) this._put(cx + 1, 1, ['☾'], 'W');
    else this._put(cx, 1, [' ▄▄ ', '████', ' ▀▀ '], 'y');
  }

  _drawClouds() {
    const g = this.g;
    const span = g.W + 24;
    for (let i = 0; i < 5; i++) {
      const shape = CLOUDS[i % CLOUDS.length];
      const far = i < 3;
      const speed = far ? 0.18 : 0.42;
      const x = g.W - (((g.dist * speed) + i * 53) % span) + 8;
      const yy = far ? 2 + (i % 2) : 1 + (i % 2) * 2;
      this._put(x, yy, shape, far ? 'D' : 'c');
    }
  }

  _drawParticles() {
    const g = this.g;
    for (const p of g.particles) {
      const gx = Math.round(p.x), gy = g.groundRow - Math.round(p.y);
      if (gx < 0 || gx >= g.W || gy < 0 || gy >= g.H) continue;
      this._curTouched[gy] = true;
      this.grid[gy][gx] = p.char;
      this.col[gy][gx] = (p.color === 't' && p.life < p.max * 0.4) ? 'D' : p.color;
    }
  }

  // Ground line, scrolling pebble pattern. The pattern is a pure
  // function of floor(dist): advancing dist by k just shifts the row
  // left by k, so cache the chars and only hash the k cells that scroll
  // in on the right instead of re-hashing all W cells every frame.
  // Rebuilt on resize, on a backwards jump (restart, or a caller setting
  // dist directly), and on the first render.
  _drawGround() {
    const g = this.g;
    const dFloor = Math.floor(g.dist);
    let gc = this._ground;
    if (!gc || gc.W !== g.W || dFloor < gc.dist) {
      const chars = new Array(g.W);
      for (let c = 0; c < g.W; c++) chars[c] = hash2(c + dFloor, 11) % 13 === 0 ? '╌' : '▔';
      gc = this._ground = { W: g.W, dist: dFloor, chars };
    } else if (dFloor > gc.dist) {
      const k = Math.min(dFloor - gc.dist, g.W);
      gc.chars.copyWithin(0, k);
      for (let c = g.W - k; c < g.W; c++) gc.chars[c] = hash2(c + dFloor, 11) % 13 === 0 ? '╌' : '▔';
      gc.dist = dFloor;
    }
    this._curTouched[g.groundRow] = true;
    const ground = this.grid[g.groundRow], groundCol = this.col[g.groundRow];
    for (let c = 0; c < g.W; c++) {
      ground[c] = gc.chars[c];
      groundCol[c] = g.night ? 'S' : 'D';
    }
  }

  // The frame as an array of row strings — the form the CLI diffs. render()
  // joins them for callers that want one string (snapshot mode, tests);
  // diffing the rows directly avoids joining the frame into one string
  // just to split it apart again every tick.
  renderRows(engine, { color = true } = {}) {
    this.g = engine;
    this._ensureBuffers();
    const g = engine;
    const prevTouched = this._touched, curTouched = this._curTouched;
    curTouched.fill(false);
    this._blank(prevTouched);
    const night = g.night;

    this._drawStars();
    this._drawHills();
    this._drawClouds();
    this._drawCelestial();
    this._drawGround();

    // obstacles
    for (const ob of g.obstacles) {
      if (ob.kind === 'cactus') {
        this._put(ob.x, g.groundRow - ob.c.h, ob.c.rows, night ? 'g' : ob.c.color);
      } else {
        const f = ob.f || FLYERS[0];
        const frame = f.frames[Math.floor(g.t * 11) % f.frames.length];
        this._put(ob.x, g.groundRow - 1 - ob.fly, [frame], f.color);
      }
    }

    // the runner - Clawd, or the Claude Code cloud skin
    const C = g.skin;
    const ducking = g.ducking && g.mode === 'run';
    let art;
    if (g.mode === 'dead') art = C.dead;
    else if (ducking) art = Math.floor(g.t * 8) % 2 ? C.duckA : C.duckB;
    else if (g.y > 0) art = C.jump;
    else art = Math.floor(g.dist / 4) % 2 ? C.runA : C.runB;
    const crabTop = g.groundRow - Math.round(g.y) - art.length;
    this._put(CRAB_X, crabTop, art, C.color, C.accent);

    this._drawParticles();

    // HUD
    const hudColor = g.flashT > 0 ? 'Y' : 'D';
    const hud = `HI ${String(g.hi).padStart(5, '0')}  ${String(g.score).padStart(5, '0')}`;
    this._text(g.W - hud.length - 1, 0, hud, hudColor);
    this._text(1, 0, 'CLAWD RUNNER', 'o');

    if (g.popupT > 0 && g.mode === 'run') this._center(2, g.popupMsg, 'Y');

    if (g.mode === 'title') {
      this._center(Math.floor(g.H / 2) - 3, TITLE, 'B');
      this._center(Math.floor(g.H / 2) - 1, SUBTITLE, 'D');
      this._center(Math.floor(g.H / 2) + 1, 'SPACE jump · ↓ duck/dive · P pause · Q quit · ^Z suspend', 'W');
      this._center(Math.floor(g.H / 2) + 3, 'press SPACE to scuttle', 'o');
    } else if (g.mode === 'dead') {
      this._center(Math.floor(g.H / 2) - 3, 'G A M E   O V E R', 'R');
      const line = g.newBest ? `score ${g.score} · NEW BEST!` : `score ${g.score} · best ${g.hi}`;
      this._center(Math.floor(g.H / 2) - 1, line, g.newBest ? 'Y' : 'W');
      this._center(Math.floor(g.H / 2) + 1, 'SPACE restart · Q quit', 'D');
    } else if (g.paused) {
      this._center(Math.floor(g.H / 2), 'P A U S E D', 'W');
    }

    // help line
    this._text(1, g.H - 1, 'SPACE jump   ↓/S duck·dive   P pause   R restart   Q quit', 'D');

    // screen shake — shift the whole composed frame by a couple cells on death
    let ox = 0, oy = 0;
    if (g.shakeT > 0) {
      const mag = Math.min(2, g.shakeT * 6);
      ox = Math.round(Math.sin(g.t * 63) * mag);
      oy = Math.round(Math.cos(g.t * 47) * mag * 0.5);
    }

    // flush grid -> rows. Screen shake is rare (only while shakeT > 0
    // right after a death), so the common no-shake frame takes a fast path
    // that skips the per-cell bounds math: with ox = oy = 0 every source
    // cell is in bounds by construction, and the general loop below is
    // only needed while the frame is actually shifted.
    const out = [];
    if (ox === 0 && oy === 0) {
      // Row cache: most rows are identical to the last frame — the ground
      // scrolls, the HUD ticks, the crab animates, roughly one row per
      // frame at 119x29 — so rebuilding all H row strings every frame and
      // letting diffRows throw ~28 of them away is pure waste. Compare each
      // composed row against the snapshot taken when it was last flushed
      // and reuse the cached string when nothing changed; flush only
      // changed rows. The cache is keyed by the `color` flag (a flip
      // re-flushes every row, since the strings embed the escapes) and is
      // invalidated on resize in _ensureBuffers. The shake path below does
      // not touch the cache: its strings are shifted, so caching them
      // would poison the next unshifted frame.
      if (!this._prevGrid) {
        this._prevGrid = Array.from({ length: g.H }, () => new Array(g.W));
        this._prevCol = Array.from({ length: g.H }, () => new Array(g.W));
        this._rowCache = new Array(g.H);
      }
      for (let r = 0; r < g.H; r++) {
        // Untouched by this frame and the last, with a fresh cache: the
        // row is blank and the snapshot already holds that blank row, so
        // the cached string is exact — skip the W-cell compare. (After a
        // shake frame _rowCacheFresh is false and every row compares:
        // the snapshot may still hold a sprite the shake frame erased.)
        if (this._rowCacheFresh && this._rowCacheColor === color
            && !curTouched[r] && !(prevTouched && prevTouched[r])) {
          out.push(this._rowCache[r]);
          continue;
        }
        const chars = this.grid[r], keys = this.col[r];
        const pChars = this._prevGrid[r], pKeys = this._prevCol[r];
        let same = this._rowCacheColor === color;
        if (same) {
          for (let c = 0; c < g.W; c++) {
            if (chars[c] !== pChars[c] || keys[c] !== pKeys[c]) { same = false; break; }
          }
        }
        if (same) {
          out.push(this._rowCache[r]);
        } else {
          const line = flushRow(chars, keys, color);
          out.push(line);
          this._rowCache[r] = line;
          for (let c = 0; c < g.W; c++) { pChars[c] = chars[c]; pKeys[c] = keys[c]; }
        }
      }
      this._rowCacheColor = color;
      this._rowCacheFresh = true;
      this._rotateTouched(prevTouched, curTouched);
      return out;
    }
    // One scratch row pair reused for every shifted row — flushRow()
    // consumes it immediately, so allocating two fresh W-arrays per row
    // (60 arrays a frame at max size) was pure GC churn on top of a
    // path that already re-flushes the whole frame.
    if (!this._shakeChars || this._shakeChars.length !== g.W) {
      this._shakeChars = new Array(g.W);
      this._shakeKeys = new Array(g.W);
    }
    const chars = this._shakeChars, keys = this._shakeKeys;
    for (let r = 0; r < g.H; r++) {
      const sr = r - oy;
      // Hoist the row bounds check and row lookups out of the cell
      // loop: sr is fixed for the row, only sc varies per cell.
      const srcChars = sr >= 0 && sr < g.H ? this.grid[sr] : null;
      const srcKeys = srcChars ? this.col[sr] : null;
      for (let c = 0; c < g.W; c++) {
        const sc = c - ox;
        const inb = srcChars && sc >= 0 && sc < g.W;
        chars[c] = inb ? srcChars[sc] : ' ';
        keys[c] = inb ? srcKeys[sc] : '';
      }
      out.push(flushRow(chars, keys, color));
    }
    // The composed grid is real even though the flush bypassed the row
    // cache, so the dirty-row sets still rotate — but the cache snapshot
    // now lags a frame, which _rowCacheFresh records for the next flush.
    this._rowCacheFresh = false;
    this._rotateTouched(prevTouched, curTouched);
    return out;
  }

  render(engine, { color = true } = {}) {
    return this.renderRows(engine, { color }).join('\n');
  }
}
