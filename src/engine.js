// Clawd Runner game engine. Pure simulation — no terminal I/O and no
// rendering here: bin/clawd.js owns the screen and keyboard, and
// src/render.js turns Engine state into a frame string.

import { CACTI, FLYERS, DEFAULT_SKIN, skinByName } from './sprites.js';
import { CRAB_X, NIGHT_EVERY, MIN_W, MAX_W, MIN_H, MAX_H, DEFAULT_W, DEFAULT_H, sanitizeHi } from './util.js';
import { Renderer } from './render.js';

const GRAVITY = 52;        // rows / s^2
const JUMP_VY = 21;        // rows / s  (apex ≈ 4.2 rows, hang ≈ 0.8 s)
const FASTFALL = 2.4;      // gravity multiplier while fast-falling (↓ in air)
const DUCK_TIME = 0.5;     // s per duck press
const JUMP_BUFFER = 0.12;  // s — a jump pressed this soon before landing still fires
const DEATH_COOLDOWN = 0.5;
const MAX_PARTICLES = 160;

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Order-preserving in-place compaction: drops elements `keep` rejects without
// allocating a fresh array. tick() runs ~40x/s, so both the obstacle and the
// particle lists used to pay a filter() allocation per frame; they share this.
function compactInPlace(arr, keep) {
  let kept = 0;
  for (let i = 0; i < arr.length; i++) {
    if (keep(arr[i])) arr[kept++] = arr[i];
  }
  arr.length = kept;
}

export class Engine {
  constructor({ width = DEFAULT_W, height = DEFAULT_H, seed = (Date.now() % 2 ** 31) | 0, hi = 0, skin = DEFAULT_SKIN } = {}) {
    this.seed = seed;
    // sanitizeHi() (src/util.js) is the shared poisoned-value guard, also
    // used by loadHi() in bin/clawd.js: a NaN/Infinity/negative/string hi
    // would stick in the HUD (and in saveIfBeaten's comparisons) forever.
    this.hi = sanitizeHi(hi);
    this.skin = skinByName(skin); // sprites.js owns the registry + fallback
    this.mode = 'title';
    this.t = 0;
    this.runCount = 0;
    this.renderer = new Renderer();
    this.resize(width, height);
    this._initRun();
  }

  resize(width, height) {
    // Non-finite dimensions (NaN/Infinity from a broken terminal size query)
    // used to poison W/H and crash render in _put (grid[NaN] is undefined).
    // Fall back to the defaults instead of trusting the caller. Fractional
    // dimensions are floored first: a W of 80.7 made `new Array(80.7)`
    // throw RangeError in the renderer's buffers, crashing the first frame.
    const w = Number.isFinite(width) ? Math.floor(width) : DEFAULT_W;
    const h = Number.isFinite(height) ? Math.floor(height) : DEFAULT_H;
    this.W = Math.max(MIN_W, Math.min(MAX_W, w));
    this.H = Math.max(MIN_H, Math.min(MAX_H, h));
    this.groundRow = this.H - 2;
  }

  _initRun() {
    this.runCount += 1;
    this.rng = mulberry32(this.seed + this.runCount);          // gameplay (spawns)
    this.vrng = mulberry32((this.seed ^ 0x9e3779b9) + this.runCount); // visuals (particles)
    this.dist = 0;
    this.speed = 17;
    this.y = 0;        // rows above ground
    this.vy = 0;
    this.duckT = 0;
    this.fastFall = false;
    this.jumpBufferT = 0;
    this.dustT = 0;
    this.obstacles = [];
    this.particles = [];
    this.spawnIn = 38 + this.rng() * 26;
    this.deadT = 0;
    this.paused = false;
    this.newBest = false;
    this.flashT = 0;
    this.shakeT = 0;
    this.popupT = 0;
    this.popupMsg = '';
    this.lastHundred = 0;
  }

  get score() { return Math.floor(this.dist / 5); }
  // Which day/night phase the run is in (0 = first day, 1 = first night,
  // ...). The renderer keys its star-field cache by it, so it is the
  // Engine's to define, not the view's to recompute from dist.
  get nightPhase() { return Math.floor(this.dist / NIGHT_EVERY); }
  get night() { return this.nightPhase % 2 === 1; }
  get difficulty() { return Math.min(1, this.dist / 2600); } // 0 → 1 over the first ~2.6k

  // True when no later tick can change the rendered frame, so the CLI can
  // skip composing it 40x/s: on the title screen nothing moves (dist is 0,
  // no obstacles, no particles), and a paused game is frozen solid by
  // tick(). A dead game animates at first — flyers keep flapping on g.t,
  // death particles fly, the screen shakes — but it settles: once the
  // shake and score flash have decayed, the particles are gone, and no
  // flyer is left on screen, dist is frozen so hills, stars, ground and
  // clouds are too, and the game-over frame can never change again.
  // Without this the CLI composed and diffed that identical frame 40x/s
  // for as long as the player sat on the death screen.
  get isFrameStatic() {
    if (this.paused || this.mode === 'title') return true;
    return this.mode === 'dead' && this.shakeT <= 0 && this.flashT <= 0
      && this.particles.length === 0
      && !this.obstacles.some((ob) => ob.kind === 'flyer');
  }

  // The duck pose is active: the duck timer is running and the crab is on
  // the ground. One predicate for the sim (collision height) and the view
  // (sprite choice), so the two can't disagree about what counts as
  // ducking. The view additionally gates on mode === 'run' — a duck timer
  // left running at death must not draw the duck pose on the game-over
  // screen — but the base predicate is shared.
  get ducking() { return this.duckT > 0 && this.y === 0; }

  // --- input --------------------------------------------------------------

  input(action) {
    if (action === 'quit') return 'quit';
    if (action === 'restart') { this._initRun(); this.mode = 'run'; return; }
    if (action === 'pause' && this.mode === 'run') { this.paused = !this.paused; return; }
    if (action === 'jump') {
      if (this.mode === 'title') { this.mode = 'run'; return; }
      if (this.mode === 'dead') {
        if (this.deadT >= DEATH_COOLDOWN) { this._initRun(); this.mode = 'run'; }
        return;
      }
      if (this.paused) return;
      if (this.y === 0) this._jump();
      else this.jumpBufferT = JUMP_BUFFER;   // buffered: fires the instant we land
      return;
    }
    if (action === 'duck' && this.mode === 'run' && !this.paused) {
      if (this.y === 0) this.duckT = DUCK_TIME;
      else this.fastFall = true;             // in the air → slam down
    }
  }

  _jump() {
    this.vy = JUMP_VY;
    this.duckT = 0;
    this.fastFall = false;
    for (let i = 0; i < 3; i++) {
      this._emit(CRAB_X + 2 + this.vrng() * 5, 0, -2 - this.vrng() * 5, 0.5, 0.25, '·', 't', 8);
    }
  }

  _land(speed) {
    const n = Math.min(7, 2 + Math.floor(speed / 4));
    for (let i = 0; i < n; i++) {
      const dir = i % 2 ? 1 : -1;
      this._emit(CRAB_X + 3 + this.vrng() * 5, 0, dir * (3 + this.vrng() * 7), 1 + this.vrng() * 2,
        0.3 + this.vrng() * 0.2, '·', 't', 13);
    }
  }

  // --- simulation ---------------------------------------------------------

  tick(dt) {
    // A non-positive or non-finite step (backwards system clock, bad caller)
    // must never move the sim backwards: a negative t makes the flyer frame
    // index negative and crashes render. Ignore the step.
    if (!Number.isFinite(dt) || dt <= 0) return;
    // A paused game is frozen solid: the clock, the particles and the timers
    // must not advance, or the PAUSED screen keeps animating — flyers flap
    // and dust falls — and no two paused frames are ever identical.
    if (this.paused) return;
    // One big step breaks the sim two ways: an obstacle can jump clean over
    // the crab's collision window in a single move (tunnelling — a cactus
    // at x=20 sails past on a tick(1) without ever colliding), and a jump's
    // whole arc collapses into one Euler step (vy goes negative at once, so
    // y never leaves 0). Split big steps into <= 1/20 s substeps so the
    // collision check sees every crossing. Total dt is capped at 1 s so a
    // stalled caller can't wedge the loop with an absurd step.
    let remaining = Math.min(dt, 1);
    while (remaining > 0) {
      const step = Math.min(1 / 20, remaining);
      remaining -= step;
      this._step(step);
    }
  }

  // Horizontal distance covered by one full jump arc at the current speed.
  // Spawn gaps and the flyer keep-apart bound both derive from it, so it
  // lives here once instead of being recomputed (and re-derived) in two places.
  _jumpCols() {
    return (2 * JUMP_VY / GRAVITY) * this.speed;
  }

  _step(dt) {
    this.t += dt;
    this._updateParticles(dt);
    if (this.shakeT > 0) this.shakeT -= dt;
    if (this.popupT > 0) this.popupT -= dt;
    // The score flash decays here with the other timers, not in the
    // run-mode section below: dying inside the 0.6s flash window used to
    // freeze the HUD yellow on the death screen forever (the early return
    // for dead mode skipped the decay, and only a restart cleared it).
    if (this.flashT > 0) this.flashT -= dt;

    if (this.mode === 'dead') { this.deadT += dt; return; }
    // No paused check needed here: tick() already returns early while
    // paused, and it is the only caller, so paused is always false here.
    if (this.mode !== 'run') return;

    // smooth speed ramp: 17 → ~48 cols/s, no kink
    this.speed = 17 + 31 * (this.dist / (this.dist + 1400));
    this.dist += this.speed * dt;
    // Track the best live: quitting mid-run (Q) must not lose a beaten score,
    // which the old death-only update did.
    if (this.score > this.hi) { this.hi = this.score; this.newBest = true; }

    const hundred = Math.floor(this.score / 100);
    if (hundred > this.lastHundred) {
      this.lastHundred = hundred;
      this.flashT = 0.6;
      this.popupT = 1.0;
      this.popupMsg = `${hundred * 100} — keep scuttling!`;
    }

    // vertical physics, with fast-fall + landing detection
    if (this.vy !== 0 || this.y > 0) {
      const wasAir = this.y > 0;
      const grav = this.fastFall ? GRAVITY * FASTFALL : GRAVITY;
      this.vy -= grav * dt;
      this.y = Math.max(0, this.y + this.vy * dt);
      if (this.y === 0) {
        const impact = -this.vy;
        this.vy = 0;
        this.fastFall = false;
        if (wasAir) this._land(impact);
        if (this.jumpBufferT > 0) this._jump();   // chain off a buffered press
      }
    }
    this.jumpBufferT = Math.max(0, this.jumpBufferT - dt);
    if (this.duckT > 0) this.duckT -= dt;

    // kick up dust while running on the ground
    this.dustT -= dt;
    if (this.y === 0 && this.dustT <= 0) {
      this.dustT = 0.07;
      const ch = ['·', '∙', '˙', '•'][Math.floor(this.vrng() * 4)];
      this._emit(CRAB_X + 1 + this.vrng() * 2, 0, -this.speed * 0.45 - this.vrng() * 4,
        1.2 + this.vrng() * 2, 0.3 + this.vrng() * 0.25, ch, 't', 9);
    }
    // occasional shooting star at night
    if (this.night && this.vrng() < 0.012) {
      this._emit(this.W * 0.5 + this.vrng() * this.W * 0.5, this.H - 5, -32 - this.vrng() * 16,
        -9 - this.vrng() * 7, 0.5, '╲', 'W', 0);
    }

    // obstacles scroll left; flyers beat forward faster than the ground scrolls
    for (const ob of this.obstacles) ob.x -= this.speed * (ob.speedMul || 1) * dt;
    // ...but a fast flyer must never overtake into an obstacle ahead of it — keep
    // at least a jump-and-recover gap so you never have to jump and duck at once.
    const safe = this._jumpCols() + 8;
    for (const ob of this.obstacles) {
      if (ob.kind !== 'flyer') continue;
      let bound = -Infinity;
      for (const other of this.obstacles) {
        if (other !== ob && other.x < ob.x) bound = Math.max(bound, other.x + other.w + safe);
      }
      if (ob.x < bound) ob.x = bound;
    }
    compactInPlace(this.obstacles, (ob) => ob.x > -8);

    this.spawnIn -= this.speed * dt;
    if (this.spawnIn <= 0) this._spawn();

    if (this._collides()) {
      this.mode = 'dead';
      this.deadT = 0;
      this.shakeT = 0.4;
      for (let i = 0; i < 22; i++) {
        const a = this.vrng() * Math.PI * 2;
        this._emit(CRAB_X + 5, 2, Math.cos(a) * (6 + this.vrng() * 16), 6 + this.vrng() * 10,
          0.5 + this.vrng() * 0.4, this.vrng() < 0.5 ? '▪' : '●', this.vrng() < 0.5 ? 'O' : 'o', 17);
      }
    }
  }

  _spawn() {
    const d = this.difficulty;
    // tier unlocks are spread out so difficulty never spikes all at once
    const tierMax = this.dist < 350 ? 0 : this.dist < 850 ? 1 : this.dist < 1500 ? 2 : 3;
    const pool = CACTI.filter((c) => c.tier <= tierMax);
    const canFly = this.dist > 550;
    let groupW = 0;
    let groupH = 1;

    if (canFly && this.rng() < 0.28) {
      // flying enemy — big bird is rare and late
      const idx = (this.dist > 1400 && this.rng() < 0.22) ? 2 : (this.rng() < 0.5 ? 0 : 1);
      const f = FLYERS[idx];
      const fly = this.rng() < 0.5 ? 0 : 2;        // 0 = must jump, 2 = must duck
      // flyers actively close in on the crab — a little faster than the ground
      this.obstacles.push({ kind: 'flyer', x: this.W + 3, fly, f, w: f.w, h: 1, speedMul: 1.3 });
      groupW = f.w;
    } else {
      const c = pool[Math.floor(this.rng() * pool.length)];
      this.obstacles.push({ kind: 'cactus', x: this.W + 3, c, w: c.w, h: c.h });
      groupW = c.w;
      groupH = c.h;
      // late-game combo: a second short cactus close enough to clear in one jump
      if (d > 0.5 && c.h <= 2 && this.rng() < 0.32) {
        const shortPool = pool.filter((p) => p.h <= 2);
        const c2 = shortPool[Math.floor(this.rng() * shortPool.length)];
        const gap = 2 + Math.floor(this.rng() * 2);
        this.obstacles.push({ kind: 'cactus', x: this.W + 3 + c.w + gap, c: c2, w: c2.w, h: c2.h });
        groupW += gap + c2.w;
        groupH = Math.max(groupH, c2.h);
      }
    }

    // Schedule the next spawn so the gap is always *reachable*. Tall obstacles
    // need an earlier launch, so they get extra setup room; slack keeps a floor
    // of breathing space even at max difficulty so a sharp player can always win.
    const jumpCols = this._jumpCols();
    const tall = groupH >= 3 ? jumpCols * 0.22 : 0;
    const minGap = Math.max(16, jumpCols * 0.6) + tall;
    const slack = Math.max(10, jumpCols * (1.5 - d));
    this.spawnIn = groupW + minGap + this.rng() * slack;
  }

  _collides() {
    const crabLo = Math.round(this.y);
    const crabHi = crabLo + (this.ducking ? 1 : 2); // forgiving: only the lower body counts
    const cx0 = CRAB_X + 2, cx1 = CRAB_X + 8;
    for (const ob of this.obstacles) {
      const ox0 = ob.x + 0.4, ox1 = ob.x + ob.w - 0.4;
      if (ox1 < cx0 || ox0 > cx1) continue;
      const flying = ob.kind !== 'cactus';
      const oLo = flying ? ob.fly : 0;
      const oHi = flying ? ob.fly + (ob.h - 1) : ob.h - 1;
      if (oHi >= crabLo && oLo <= crabHi) return true;
    }
    return false;
  }

  // --- particles ----------------------------------------------------------

  _emit(x, y, vx, vy, life, char, color, g) {
    if (this.particles.length >= MAX_PARTICLES) return;
    this.particles.push({ x, y, vx, vy, life, max: life, char, color, g });
  }

  _updateParticles(dt) {
    if (!this.particles.length) return;
    for (const p of this.particles) {
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vy -= p.g * dt;
      p.life -= dt;
    }
    compactInPlace(this.particles, (p) => p.life > 0);
  }

  // --- rendering ----------------------------------------------------------
  // The frame itself is composed in src/render.js: the Engine owns the
  // simulation only, and the Renderer reads this state without mutating it.

  render({ color = true } = {}) {
    return this.renderer.render(this, { color });
  }

  // The frame as row strings — the form the CLI diffs (see renderRows in
  // src/render.js); render() above is the joined-string form.
  renderRows({ color = true } = {}) {
    return this.renderer.renderRows(this, { color });
  }
}
