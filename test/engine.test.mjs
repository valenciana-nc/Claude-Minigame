// Headless engine tests. Run: npm test
import assert from 'node:assert/strict';
import { Engine } from '../src/engine.js';
import { FLYERS, CRAB, CLAUDE } from '../src/sprites.js';

let passed = 0;
function test(name, fn) {
  fn();
  console.log('  ok - ' + name);
  passed++;
}

test('non-finite dimensions fall back to defaults instead of crashing render', () => {
  const g = new Engine({ width: NaN, height: Infinity, seed: 1 });
  assert.equal(g.W, 80);
  assert.equal(g.H, 20);
  g.input('jump');
  for (let i = 0; i < 10; i++) g.tick(1 / 30);
  for (const line of g.render({ color: false }).split('\n')) {
    assert.equal(line.length, 80);
  }
  g.resize(NaN, NaN);
  assert.equal(g.W, 80);
  assert.equal(g.H, 20);
});

test('fractional dimensions are floored instead of crashing render', () => {
  // resize() guarded non-finite sizes but not fractional ones: W=80.7
  // made `new Array(80.7)` throw RangeError in the renderer's buffers,
  // so a broken terminal size query crashed the game on its first frame.
  const g = new Engine({ width: 80.7, height: 20.9, seed: 1 });
  assert.equal(g.W, 80, 'fractional width must floor to an integer grid');
  assert.equal(g.H, 20, 'fractional height must floor to an integer grid');
  assert.equal(g.groundRow, 18);
  g.input('jump');
  for (let i = 0; i < 10; i++) g.tick(1 / 30);
  const frame = g.render({ color: false }).split('\n');
  assert.equal(frame.length, 20);
  for (const line of frame) assert.equal(line.length, 80);
  g.resize(100.5, 25.5);
  assert.equal(g.W, 100);
  assert.equal(g.H, 25);
  assert.doesNotThrow(() => g.render({ color: false }), 'a fractional resize must render cleanly');
});

test('a non-finite, negative, or non-numeric hi starts at 0 instead of poisoning the HUD', () => {
  for (const bad of [NaN, Infinity, -Infinity, -5, 'abc', undefined]) {
    assert.equal(new Engine({ seed: 1, hi: bad }).hi, 0, `hi=${bad} must start at 0`);
  }
  assert.equal(new Engine({ seed: 1, hi: 3.7 }).hi, 3, 'a fractional hi is floored');
  assert.equal(new Engine({ seed: 1, hi: 42 }).hi, 42, 'a valid hi is kept');
});

test('tick ignores a non-positive or non-finite dt instead of rewinding the sim', () => {
  const g = new Engine({ width: 78, height: 18, seed: 1 });
  g.input('jump');
  g.obstacles.push({ kind: 'flyer', x: 20, fly: 0, f: FLYERS[0], w: FLYERS[0].w, h: 1, speedMul: 1 });
  for (let i = 0; i < 10; i++) g.tick(1 / 30);
  const t = g.t, dist = g.dist;
  for (const bad of [-5, 0, NaN, Infinity]) g.tick(bad);
  assert.equal(g.t, t, 'sim time must not move backwards');
  assert.equal(g.dist, dist, 'distance must not rewind');
  // A negative t used to make the flyer frame index negative and crash render.
  assert.doesNotThrow(() => g.render({ color: false }));
});

test('every rendered line is exactly W chars (plain mode)', () => {
  const g = new Engine({ width: 78, height: 18, seed: 1 });
  g.input('jump');
  for (let i = 0; i < 400; i++) {
    g.tick(1 / 30);
    if (i % 50 === 0) {
      for (const line of g.render({ color: false }).split('\n')) {
        assert.equal(line.length, g.W, `line width ${line.length} != ${g.W}`);
      }
    }
  }
});

test('jump lifts the crab and gravity brings it back', () => {
  const g = new Engine({ width: 78, height: 18, seed: 2 });
  g.input('jump'); // start
  g.input('jump'); // actual jump
  g.tick(0.2);
  assert.ok(g.y > 1, 'crab should be airborne');
  for (let i = 0; i < 60; i++) g.tick(1 / 30);
  assert.equal(g.y, 0, 'crab should land');
});

test('running into a cactus kills the crab', () => {
  const g = new Engine({ width: 78, height: 18, seed: 3 });
  g.input('jump');
  g.obstacles.push({ kind: 'cactus', x: 20, c: { w: 2, h: 2, rows: ['▟▖', '▐▌'], color: 'G' }, w: 2, h: 2 });
  for (let i = 0; i < 200 && g.mode !== 'dead'; i++) g.tick(1 / 30);
  assert.equal(g.mode, 'dead');
});

test('the score flash decays on the death screen instead of freezing yellow', () => {
  // Dying inside the 0.6s flash window (crossing a 100-point milestone)
  // used to freeze flashT: the decay lived in the run-mode section, and
  // the dead-mode early return skipped it, so the HUD stayed yellow
  // until a restart cleared it.
  const g = new Engine({ width: 78, height: 18, seed: 3 });
  g.input('jump');
  g.dist = 499.5; // score 99
  g.tick(1 / 30); // cross 100 -> flashT = 0.6
  assert.ok(g.flashT > 0.5, `crossing 100 must start the flash (saw ${g.flashT})`);
  g.obstacles.push({ kind: 'cactus', x: 6, c: { w: 3, h: 2, rows: ['███', '███'], color: 'G' }, w: 3, h: 2 });
  g.tick(1 / 30); // collision -> dead
  assert.equal(g.mode, 'dead');
  assert.ok(g.flashT > 0, 'the flash must still be lit at the moment of death');
  for (let i = 0; i < 20; i++) g.tick(0.1); // 2s on the death screen
  // The decay subtracts without clamping (like shakeT/popupT), so it may
  // land a hair below zero; the HUD reads `flashT > 0`, so <= 0 is off.
  assert.ok(g.flashT <= 0, `the flash must decay away while dead (saw ${g.flashT})`);
});

test('jumping over a cactus survives', () => {
  const g = new Engine({ width: 78, height: 18, seed: 4 });
  g.input('jump');
  g.spawnIn = 1e9; // no random spawns
  g.obstacles.push({ kind: 'cactus', x: 24, c: { w: 2, h: 2, rows: ['▟▖', '▐▌'], color: 'G' }, w: 2, h: 2 });
  let jumped = false;
  for (let i = 0; i < 300; i++) {
    const ob = g.obstacles[0];
    if (!jumped && ob && (ob.x - 8) / g.speed < 0.45) { g.input('jump'); jumped = true; }
    g.tick(1 / 30);
  }
  assert.equal(g.mode, 'run', 'crab should have cleared the cactus');
});

test('ducking under a high bug survives, standing dies', () => {
  const duck = new Engine({ width: 78, height: 18, seed: 5 });
  duck.input('jump');
  duck.spawnIn = 1e9;
  duck.obstacles.push({ kind: 'bug', x: 18, fly: 2, w: 3, h: 1 });
  for (let i = 0; i < 120; i++) { duck.input('duck'); duck.tick(1 / 30); }
  assert.equal(duck.mode, 'run', 'ducking crab should survive a fly-height-2 bug');

  const stand = new Engine({ width: 78, height: 18, seed: 5 });
  stand.input('jump');
  stand.spawnIn = 1e9;
  stand.obstacles.push({ kind: 'bug', x: 18, fly: 2, w: 3, h: 1 });
  for (let i = 0; i < 120 && stand.mode !== 'dead'; i++) stand.tick(1 / 30);
  assert.equal(stand.mode, 'dead', 'standing crab should eat the bug');
});

test('night mode renders stars without exploding', () => {
  const g = new Engine({ width: 78, height: 18, seed: 6 });
  g.input('jump');
  g.dist = 2500; // forced night
  g.tick(1 / 30);
  assert.ok(g.night);
  const out = g.render({ color: false });
  assert.ok(out.includes('·'), 'expected stars at night');
});

test('hi-score updates live during the run, not only at death', () => {
  const g = new Engine({ width: 78, height: 18, seed: 7, hi: 0 });
  g.input('jump');
  for (let i = 0; i < 60; i++) g.tick(1 / 30);
  assert.equal(g.mode, 'run');
  assert.ok(g.score > 0, 'run should have scored');
  assert.equal(g.hi, g.score, 'a beaten best must be recorded before death');
  assert.equal(g.newBest, true);
});

test('restart resets the run and keeps hi-score', () => {
  const g = new Engine({ width: 78, height: 18, seed: 7, hi: 0 });
  g.input('jump');
  g.dist = 600;
  g.obstacles.push({ kind: 'cactus', x: 8, c: { w: 2, h: 2, rows: ['▟▖', '▐▌'], color: 'G' }, w: 2, h: 2 });
  for (let i = 0; i < 60 && g.mode !== 'dead'; i++) g.tick(1 / 30);
  assert.equal(g.mode, 'dead');
  const hi = g.hi;
  assert.ok(hi >= 120, 'hi should record the run');
  g.tick(0.6);
  g.input('jump'); // restart after cooldown
  assert.equal(g.mode, 'run');
  assert.equal(g.score, 0);
  assert.equal(g.hi, hi);
});

test('restart clears pause state', () => {
  const g = new Engine({ width: 78, height: 18, seed: 7 });
  g.input('jump');
  g.input('pause');
  assert.equal(g.paused, true);
  g.input('restart');
  const dist = g.dist;
  g.tick(1 / 30);
  assert.equal(g.mode, 'run');
  assert.equal(g.paused, false);
  assert.ok(g.dist > dist, 'restarted run should advance immediately');
});

test('fast-fall: ducking in the air slams the crab down quicker', () => {
  const a = new Engine({ width: 78, height: 18, seed: 8 });
  const b = new Engine({ width: 78, height: 18, seed: 8 });
  for (const g of [a, b]) { g.input('jump'); g.input('jump'); } // start, then jump
  for (let i = 0; i < 6; i++) { a.tick(1 / 40); b.tick(1 / 40); } // rise together
  for (let i = 0; i < 10; i++) { a.input('duck'); a.tick(1 / 40); b.tick(1 / 40); }
  assert.ok(b.y > 0, 'control crab should still be airborne');
  assert.ok(a.y < b.y, `fast-falling crab should be lower (${a.y.toFixed(2)} < ${b.y.toFixed(2)})`);
});

test('jump buffer: a press just before landing fires a hop on touchdown', () => {
  const g = new Engine({ width: 78, height: 18, seed: 8 });
  g.input('jump'); g.input('jump');
  while (g.y > 0.3) g.tick(1 / 60);     // fall almost to the ground
  g.input('jump');                       // buffered (still airborne)
  for (let i = 0; i < 4; i++) g.tick(1 / 60);
  assert.ok(g.y > 0.2, 'buffered jump should re-launch right after landing');
});

test('a low flyer must be jumped — ducking does not save you', () => {
  const duck = new Engine({ width: 78, height: 18, seed: 9 });
  duck.input('jump'); duck.spawnIn = 1e9;
  duck.obstacles.push({ kind: 'flyer', x: 18, fly: 0, f: FLYERS[0], w: 3, h: 1 });
  for (let i = 0; i < 120 && duck.mode !== 'dead'; i++) { duck.input('duck'); duck.tick(1 / 40); }
  assert.equal(duck.mode, 'dead', 'ducking a ground-level flyer should fail');

  const jump = new Engine({ width: 78, height: 18, seed: 9 });
  jump.input('jump'); jump.spawnIn = 1e9;
  jump.obstacles.push({ kind: 'flyer', x: 26, fly: 0, f: FLYERS[0], w: 3, h: 1 });
  let hopped = false;
  for (let i = 0; i < 200; i++) {
    const ob = jump.obstacles[0];
    if (!hopped && ob && (ob.x - 9) / jump.speed < 0.4) { jump.input('jump'); hopped = true; }
    jump.tick(1 / 40);
  }
  assert.equal(jump.mode, 'run', 'jumping the low flyer should clear it');
});

test('spawn gaps stay reachable: a competent bot clears well into the hard zone', () => {
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    const e = new Engine({ width: 78, height: 18, seed });
    e.input('jump');
    for (let i = 0; i < 6000 && e.mode !== 'dead'; i++) {
      const f = e.obstacles.filter((o) => o.x + o.w > 8).sort((p, q) => p.x - q.x)[0];
      if (f && e.mode === 'run') {
        const flying = f.kind !== 'cactus';
        const lead = (f.x - 10) / (e.speed * (f.speedMul || 1)); // anticipate fast flyers

        if ((!flying || f.fly === 0) && e.y === 0 && lead < 0.4 && lead > -0.02) e.input('jump');
        if (flying && f.fly === 2 && e.y === 0 && lead < 0.28) e.input('duck');
      }
      e.tick(1 / 40);
    }
    assert.ok(e.score >= 200, `seed ${seed} only reached ${e.score} — gaps may be unfair`);
  }
});

test('a fast flyer never overtakes the obstacle ahead of it', () => {
  // Flyers scroll 1.3x faster than the ground, so one closing in on a
  // cactus ahead must be held a jump-and-recover gap back — otherwise the
  // player faces a jump and a duck at once. The bot-survival test only
  // implies this; nothing pinned the clamp itself.
  const g = new Engine({ width: 78, height: 18, seed: 7 });
  g.input('jump');
  g.spawnIn = 1e9;
  g.obstacles.push({ kind: 'cactus', x: 50, c: { w: 3, h: 2, rows: ['███', '███'], color: 'G' }, w: 3, h: 2 });
  g.obstacles.push({ kind: 'flyer', x: 56, fly: 0, f: FLYERS[0], w: 3, h: 1, speedMul: 1.3 });
  const safe = g._jumpCols() + 8;
  for (let i = 0; i < 40; i++) g.tick(1 / 30); // flyer would close ~31 cols unclamped
  const cactus = g.obstacles.find((o) => o.kind === 'cactus');
  const flyer = g.obstacles.find((o) => o.kind === 'flyer');
  assert.ok(cactus && flyer, 'both obstacles must still be on screen');
  assert.ok(flyer.x > cactus.x + cactus.w, 'the flyer must stay behind the cactus, never overtake it');
  const gap = flyer.x - (cactus.x + cactus.w);
  assert.ok(gap >= safe - 0.01, `the flyer must keep a jump-and-recover gap (gap ${gap.toFixed(1)} < ${safe.toFixed(1)})`);
  assert.equal(g.mode, 'run', 'the held flyer must not have killed the crab');

  // And a flyer with plenty of room is not held back: it closes at full speed.
  const free = new Engine({ width: 78, height: 18, seed: 7 });
  free.input('jump');
  free.spawnIn = 1e9;
  free.obstacles.push({ kind: 'cactus', x: 50, c: { w: 3, h: 2, rows: ['███', '███'], color: 'G' }, w: 3, h: 2 });
  free.obstacles.push({ kind: 'flyer', x: 90, fly: 0, f: FLYERS[0], w: 3, h: 1, speedMul: 1.3 });
  for (let i = 0; i < 10; i++) free.tick(1 / 30);
  const freeFlyer = free.obstacles.find((o) => o.kind === 'flyer');
  assert.ok(freeFlyer.x < 90 - 5, 'a flyer with room must still close in');
  assert.ok(freeFlyer.x - 53 > free._jumpCols() + 8, 'a flyer beyond the bound must not be clamped');
});

test('early spawns are tier 0 only and flyers never appear before dist 550', () => {
  // The tier unlocks and the flyer gate are the early-game fairness
  // promise; the bot-survival test would likely still pass if a tall
  // tier-3 cactus spawned on the first screen, so pin the gates directly.
  const g = new Engine({ width: 78, height: 18, seed: 7 });
  g.input('jump');
  g.dist = 100;
  let sawFlyer = false, maxTier = 0;
  for (let i = 0; i < 200; i++) {
    g.obstacles = [];
    g._spawn();
    for (const ob of g.obstacles) {
      if (ob.kind === 'flyer') sawFlyer = true;
      if (ob.kind === 'cactus') maxTier = Math.max(maxTier, ob.c.tier);
    }
  }
  assert.equal(sawFlyer, false, 'no flyer may spawn before dist 550');
  assert.equal(maxTier, 0, 'only tier-0 cacti may spawn before dist 350');
});

test('late spawns include flyers and top-tier cacti', () => {
  // The mirror of the early-game gate: past the unlocks, the hard stuff
  // must actually show up, or the late game would stay flat forever.
  const g = new Engine({ width: 78, height: 18, seed: 7 });
  g.input('jump');
  g.dist = 2000;
  let sawFlyer = false, sawTier3 = false;
  for (let i = 0; i < 300; i++) {
    g.obstacles = [];
    g._spawn();
    for (const ob of g.obstacles) {
      if (ob.kind === 'flyer') sawFlyer = true;
      if (ob.kind === 'cactus' && ob.c.tier === 3) sawTier3 = true;
    }
  }
  assert.ok(sawFlyer, 'flyers must appear once dist passes 550');
  assert.ok(sawTier3, 'tier-3 cacti must appear once dist passes 1500');
});

test('the orange Clawd runner renders at width W in every state', () => {
  const c = new Engine({ width: 78, height: 18, seed: 2 });
  c.input('jump');
  for (let i = 0; i < 200; i++) {
    if (i === 30) c.input('jump');   // sample an airborne frame
    if (i === 90) c.input('duck');   // sample a duck frame
    c.tick(1 / 40);
    for (const line of c.render({ color: false }).split('\n')) {
      assert.equal(line.length, c.W, 'every line must render at exactly W');
    }
  }
});

test('the claude skin renders at width W and falls back safely', () => {
  const g = new Engine({ width: 78, height: 18, seed: 11, skin: 'claude' });
  assert.equal(g.skin, CLAUDE, 'skin option should select the claude sprite');
  g.input('jump');
  for (let i = 0; i < 200; i++) {
    if (i === 30) g.input('jump');   // sample an airborne frame
    if (i === 90) g.input('duck');   // sample a duck frame
    g.tick(1 / 40);
    for (const line of g.render({ color: false }).split('\n')) {
      assert.equal(line.length, g.W, 'every line must render at exactly W');
    }
  }
  const fallback = new Engine({ width: 78, height: 18, seed: 11, skin: 'banana' });
  assert.equal(fallback.skin, CRAB, 'unknown skin names fall back to the crab');
});

test('color mode emits ANSI escapes, plain mode emits none', () => {
  // The default render path is color; nothing asserted it actually
  // produces escape sequences (or that --plain strips them).
  const g = new Engine({ width: 78, height: 18, seed: 2 });
  g.input('jump');
  for (let i = 0; i < 30; i++) g.tick(1 / 40);
  assert.ok(g.render({ color: true }).includes('\x1b['), 'color render must carry ANSI codes');
  assert.ok(!g.render({ color: false }).includes('\x1b'), 'plain render must be escape-free');
});

test('particle count never exceeds the cap over a long run', () => {
  const g = new Engine({ width: 78, height: 18, seed: 2 });
  g.input('jump');
  let maxSeen = 0, everAny = false;
  for (let i = 0; i < 3000 && g.mode !== 'dead'; i++) {
    if (i % 25 === 0) g.input('jump'); // jump + land + dust churn
    g.tick(1 / 40);
    maxSeen = Math.max(maxSeen, g.particles.length);
    if (g.particles.length > 0) everAny = true;
  }
  assert.ok(everAny, 'the run must actually emit particles (guards a vacuous pass)');
  assert.ok(maxSeen <= 160, `particles peaked at ${maxSeen}, over the 160 cap`);
});

test('night stars survive a resize (star cache rebuilds)', () => {
  // The star field is cached per phase + grid size (Nov 2 perf change);
  // a resize must rebuild it, not serve a stale field for the old size.
  const g = new Engine({ width: 78, height: 18, seed: 6 });
  g.input('jump');
  g.dist = 2500; // forced night
  g.tick(1 / 30);
  assert.ok(g.render({ color: false }).includes('·'), 'expected stars at night');
  g.resize(100, 20);
  g.tick(1 / 30);
  assert.ok(g.night, 'still night after the resize');
  assert.ok(g.render({ color: false }).includes('·'), 'stars must survive a resize');
});

test('death cooldown: jumping too soon after death does nothing', () => {
  const g = new Engine({ width: 78, height: 18, seed: 7, hi: 0 });
  g.input('jump');
  g.obstacles.push({ kind: 'cactus', x: 8, c: { w: 2, h: 2, rows: ['▟▖', '▐▌'], color: 'G' }, w: 2, h: 2 });
  for (let i = 0; i < 60 && g.mode !== 'dead'; i++) g.tick(1 / 30);
  assert.equal(g.mode, 'dead');
  g.input('jump'); // inside the 0.5 s cooldown — must not restart
  assert.equal(g.mode, 'dead', 'a jump during the death cooldown must be ignored');
  g.tick(0.6);
  g.input('jump');
  assert.equal(g.mode, 'run', 'the same jump after the cooldown restarts');
});

test('pause blocks jumping and freezes the run', () => {
  const g = new Engine({ width: 78, height: 18, seed: 7 });
  g.input('jump');
  g.input('pause');
  assert.equal(g.paused, true);
  g.input('jump'); // paused — must not launch
  assert.equal(g.y, 0, 'a paused crab must stay on the ground');
  const dist = g.dist;
  g.tick(1 / 30);
  assert.equal(g.dist, dist, 'a paused run must not advance');
  g.input('pause'); // unpause
  g.tick(1 / 30);
  assert.ok(g.dist > dist, 'unpausing must resume the run');
});

test('pause freezes the clock and the rendered frame', () => {
  const g = new Engine({ width: 78, height: 18, seed: 7 });
  g.input('jump');
  g.input('jump'); // dust particles in the air
  for (let i = 0; i < 30; i++) g.tick(1 / 30);
  // A flyer on screen guarantees the frame would animate if the clock ran:
  // its wing frame is Math.floor(t * 11) % frames.length.
  g.obstacles.push({ kind: 'flyer', x: 20, fly: 0, f: FLYERS[0], w: FLYERS[0].w, h: 1, speedMul: 1 });
  g.input('pause');
  const t = g.t;
  const frame = g.render({ color: false });
  for (let i = 0; i < 30; i++) {
    g.tick(1 / 30);
    assert.equal(g.render({ color: false }), frame, 'a paused frame must not change');
  }
  assert.equal(g.t, t, 'sim time must not advance while paused');
  g.input('pause'); // unpause
  for (let i = 0; i < 10; i++) g.tick(1 / 30);
  assert.ok(g.t > t, 'unpausing must resume the clock');
  assert.notEqual(g.render({ color: false }), frame, 'unpausing must animate again (guards a vacuous pass)');
});

test('a large dt cannot tunnel an obstacle past the crab', () => {
  // One tick(1) used to move a cactus from x=20 to x=3 in a single step,
  // jumping clean over the crab's collision window without ever colliding.
  const g = new Engine({ width: 78, height: 18, seed: 3 });
  g.input('jump');
  g.spawnIn = 1e9;
  g.obstacles.push({ kind: 'cactus', x: 20, c: { w: 2, h: 2, rows: ['▟▖', '▐▌'], color: 'G' }, w: 2, h: 2 });
  g.tick(1);
  assert.equal(g.mode, 'dead', 'the cactus must cross the crab, not teleport past it');
});

test('a large dt still launches a jump instead of collapsing the arc', () => {
  // One tick(0.5) used to collapse the whole jump into a single Euler
  // step: vy went negative at once and y never left 0.
  const g = new Engine({ width: 78, height: 18, seed: 2 });
  g.input('jump');
  g.input('jump');
  g.tick(0.5);
  assert.ok(g.y > 0, 'a jump must leave the ground even on a big step');
  for (let i = 0; i < 120; i++) g.tick(1 / 30);
  assert.equal(g.y, 0, 'the crab must still land (guards a vacuous pass)');
});

test('an absurd dt is capped instead of wedging the sim', () => {
  const g = new Engine({ width: 78, height: 18, seed: 2 });
  g.input('jump');
  g.tick(3600); // must return promptly — total dt caps at 1 s
  assert.ok(g.t <= 1, 'sim time must not advance by the full absurd step');
  assert.doesNotThrow(() => g.render({ color: false }));
});

test('ducking expires after half a second — one press does not last the whole approach', () => {
  // DUCK_TIME is 0.5 s, but the duck test only ever held the key down, so
  // a duck that never expired would pass it. One press against a far
  // mid flyer must lapse before the flyer arrives and kill the crab.
  const once = new Engine({ width: 78, height: 18, seed: 5 });
  once.input('jump');
  once.spawnIn = 1e9;
  once.obstacles.push({ kind: 'flyer', x: 40, fly: 2, w: 3, h: 1 });
  once.input('duck'); // single press, never repeated
  for (let i = 0; i < 200 && once.mode !== 'dead'; i++) once.tick(1 / 40);
  assert.equal(once.mode, 'dead', 'a lapsed duck must not save the crab');
  assert.ok(once.duckT <= 0, 'duckT must have run out');
});

test('jump buffer expires when pressed too early — no re-jump on landing', () => {
  // The mirror of the buffered-hop test: a jump pressed at the apex (a
  // ~0.8 s arc) must lapse its 0.12 s buffer long before touchdown, so
  // the crab lands and stays down instead of hopping again.
  const g = new Engine({ width: 78, height: 18, seed: 8 });
  g.input('jump'); g.input('jump');
  while (g.vy > 0) g.tick(1 / 60); // rise to the apex
  assert.ok(g.y > 3, 'must be near the apex when the early press lands');
  g.input('jump'); // buffered too early
  for (let i = 0; i < 120 && g.y !== 0; i++) g.tick(1 / 60);
  assert.equal(g.y, 0, 'the crab must land');
  for (let i = 0; i < 10; i++) g.tick(1 / 60);
  assert.equal(g.y, 0, 'an expired buffer must not re-launch on landing');
});

test('a fresh Engine uses the default 80x20 grid', () => {
  // Every test passed explicit dimensions, so the constructor defaults
  // (the size a direct API user gets) were never pinned.
  const g = new Engine({ seed: 1 });
  assert.equal(g.W, 80);
  assert.equal(g.H, 20);
  assert.equal(g.groundRow, 18);
  assert.equal(g.mode, 'title');
});

test('duck and pause are no-ops on the title screen', () => {
  const g = new Engine({ width: 78, height: 18, seed: 7 });
  assert.equal(g.mode, 'title');
  g.input('duck');
  g.input('pause');
  assert.equal(g.mode, 'title', 'title screen must not react to duck/pause');
  assert.equal(g.paused, false);
  assert.equal(g.duckT, 0);
});

test('same seed renders byte-identical frames across a full run', () => {
  // Locks the determinism the snapshot workflow relies on (manual md5
  // checks): same seed + same inputs must produce the same frames, so a
  // refactor that changes the sim shows up here instead of in a diff.
  function play(seed) {
    const g = new Engine({ width: 78, height: 18, seed });
    g.input('jump');
    const frames = [];
    for (let i = 0; i < 600 && g.mode !== 'dead'; i++) {
      const f = g.obstacles.filter((o) => o.x + o.w > 8).sort((p, q) => p.x - q.x)[0];
      if (f && g.mode === 'run') {
        const flying = f.kind !== 'cactus';
        const lead = (f.x - 10) / (g.speed * (f.speedMul || 1));
        if ((!flying || f.fly === 0) && g.y === 0 && lead < 0.4 && lead > -0.02) g.input('jump');
        if (flying && f.fly === 2 && g.y === 0 && lead < 0.28) g.input('duck');
      }
      g.tick(1 / 40);
      if (i % 50 === 0) frames.push(g.render({ color: false }));
    }
    return frames.join('\n===\n');
  }
  const a = play(42), b = play(42);
  assert.equal(a, b, 'same seed must render identically');
  assert.notEqual(a, play(43), 'different seeds must diverge (guards a vacuous pass)');
});

test('render fast path and shake path agree when the shake offset is zero', () => {
  const g = new Engine({ width: 78, height: 18, seed: 7 });
  g.input('jump');
  for (let i = 0; i < 120; i++) g.tick(1 / 30); // mid-run scene, obstacles + dust
  const plain = g.render({ color: false });
  const colored = g.render();
  // A dying shake so small its offset rounds to zero still takes the
  // general (shifted) loop; the output must be identical to the fast path.
  g.shakeT = 0.01;
  assert.equal(g.render({ color: false }), plain);
  assert.equal(g.render(), colored);
  // And a real shake still shifts the frame instead of crashing or
  // changing its dimensions: H lines, each W chars when plain.
  g.shakeT = 0.4;
  g.t = Math.PI / 126; // sin(t*63) = 1, so ox = 2, oy = 0
  const shaken = g.render({ color: false }).split('\n');
  assert.equal(shaken.length, 18);
  for (const line of shaken) assert.equal(line.length, 78);
  assert.notEqual(shaken.join('\n'), plain, 'a real shake must visibly shift the frame');
});

test('resize clamps dimensions to the supported range', () => {
  // Only non-finite dimensions were locked; an over- or under-sized
  // terminal (or a bad caller) could still ask for a 200-wide or
  // 5-row grid, and nothing pinned the clamp.
  const g = new Engine({ width: 78, height: 18, seed: 7 });
  g.resize(200, 50);
  assert.equal(g.W, 120, 'width must cap at 120');
  assert.equal(g.H, 30, 'height must cap at 30');
  g.resize(10, 5);
  assert.equal(g.W, 60, 'width must floor at 60');
  assert.equal(g.H, 15, 'height must floor at 15');
  g.resize(80, 20);
  assert.equal(g.W, 80);
  assert.equal(g.H, 20, 'an in-range resize must pass through');
});

test('score, night, and difficulty follow distance', () => {
  const g = new Engine({ width: 78, height: 18, seed: 7 });
  assert.equal(g.score, 0);
  assert.equal(g.night, false, 'day at the start');
  assert.equal(g.difficulty, 0, 'easiest at the start');
  g.dist = 4.9;
  assert.equal(g.score, 0, 'score floors at dist/5');
  g.dist = 5;
  assert.equal(g.score, 1);
  g.dist = 2400; // one full day/night phase
  assert.equal(g.night, true, 'night in the second phase');
  assert.ok(g.difficulty > 0.9 && g.difficulty < 1, 'difficulty nearly maxed by 2400');
  g.dist = 4800; // third phase — day again
  assert.equal(g.night, false, 'day returns in the third phase');
  g.dist = 2600;
  assert.equal(g.difficulty, 1, 'difficulty caps at 1');
});

test("input('quit') returns 'quit' for the caller to act on", () => {
  // The key handler maps keys to actions and bin/clawd.js relies on the
  // engine answering 'quit'; nothing tested the return value itself.
  const g = new Engine({ width: 78, height: 18, seed: 7 });
  assert.equal(g.input('quit'), 'quit');
  assert.equal(g.mode, 'title', 'quitting must not change the game state');
});

test("input('restart') from the title screen starts a run immediately", () => {
  // Restart used to be exercised only from run/dead states; from the
  // title it must also drop straight into a run, not sit on the title.
  const g = new Engine({ width: 78, height: 18, seed: 7 });
  assert.equal(g.mode, 'title');
  g.input('restart');
  assert.equal(g.mode, 'run');
  const dist = g.dist;
  g.tick(1 / 30);
  assert.ok(g.dist > dist, 'the restarted run must advance immediately');
});

test('isFrameStatic is true for title, paused, and settled death screens', () => {
  // The CLI skips composing static frames; a wrong true here would freeze
  // a live screen, a wrong false just wastes a render — so pin every mode,
  // including dead, where a flyer on screen keeps flapping on g.t.
  const g = new Engine({ width: 78, height: 18, seed: 7 });
  assert.equal(g.isFrameStatic, true, 'title screen never moves');
  const titleFrame = g.render({ color: false });
  for (let i = 0; i < 30; i++) g.tick(1 / 30);
  assert.equal(g.render({ color: false }), titleFrame, 'title frame must be identical across ticks');
  g.input('jump');
  assert.equal(g.isFrameStatic, false, 'a running game animates');
  g.input('pause');
  assert.equal(g.isFrameStatic, true, 'a paused game is frozen');
  g.input('pause');
  assert.equal(g.isFrameStatic, false, 'unpausing animates again');
  // Dead, with a flyer still flapping on screen.
  g.obstacles.push({ kind: 'flyer', x: 20, fly: 0, f: FLYERS[0], w: FLYERS[0].w, h: 1, speedMul: 1 });
  g.obstacles.push({ kind: 'cactus', x: 8, c: { w: 2, h: 2, rows: ['▟▖', '▐▌'], color: 'G' }, w: 2, h: 2 });
  for (let i = 0; i < 60 && g.mode !== 'dead'; i++) g.tick(1 / 30);
  assert.equal(g.mode, 'dead');
  assert.equal(g.isFrameStatic, false, 'a dead game still animates (flapping flyers, particles, shake)');
  // Settled death: flyer gone, shake/flash decayed, particles spent —
  // the frame can never change again, so the CLI may skip composing it.
  g.obstacles = g.obstacles.filter((ob) => ob.kind !== 'flyer');
  for (let i = 0; i < 90; i++) g.tick(1 / 30);
  assert.equal(g.isFrameStatic, true, 'a settled death screen never moves');
  const deadFrame = g.render({ color: false });
  for (let i = 0; i < 30; i++) g.tick(1 / 30);
  assert.equal(g.render({ color: false }), deadFrame, 'settled death frame must be identical across ticks');
});

console.log(`\n${passed} tests passed 🦀`);
