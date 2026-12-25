// Snapshot mode — headless bot run, prints frames as plain text (debug/CI).
//
// It used to live inline in bin/clawd.js, which mixed CLI orchestration
// with a second program mode: the bot loop, the tick budget, and the
// synchronous-write/EPIPE handling all sat between the arg parsing and
// the interactive setup. It now lives here as one entry point that takes
// already-parsed options and exits the process when done, so interactive
// mode never runs after it and bin/clawd.js reads as arg parsing →
// mode dispatch → interactive setup.

import fs from 'node:fs';
import { Engine } from './engine.js';
import { DEFAULT_SKIN } from './sprites.js';
import { botAction } from './bot.js';

export function runSnapshot({ frames = 8, every = 25, seed, hi = 0, skin = DEFAULT_SKIN, color = true } = {}) {
  // A numeric flag with garbage/zero/negative input (--snapshot abc, --every 0)
  // used to make the print loop exit 0 having printed nothing: NaN and 0 both
  // fail the loop condition from the start. Coerce to a positive integer,
  // falling back to the default, so a typo still shows a run.
  const positiveInt = (raw, dflt) => {
    const n = Math.floor(Number(raw));
    return Number.isFinite(n) && n > 0 ? n : dflt;
  };
  const frameCount = positiveInt(frames, 8);
  const game = new Engine({ width: 78, height: 18, seed, hi, skin });
  game.input('jump'); // leave title screen
  const dt = 1 / 30;
  let printed = 0, ticks = 0;
  // The print loop below is capped at MAX_TICKS so a wild --every can't
  // hang the run — but that cap used to silently swallow the request:
  // --every 99999 printed nothing and --snapshot 500 --every 25 printed
  // only 400 frames, both exiting 0. Clamp both knobs so the requested
  // frames always fit inside the tick budget.
  const MAX_TICKS = 10000;
  const printEvery = Math.min(
    positiveInt(every, 25),
    Math.max(1, Math.floor((MAX_TICKS - 1) / frameCount)),
  );
  const frameBudget = Math.min(frameCount, MAX_TICKS - 1);
  while (printed < frameBudget && ticks < MAX_TICKS) {
    // The bot decides the press; the loop just feeds it to the sim.
    const action = botAction(game);
    if (action) game.input(action);
    game.tick(dt);
    if (++ticks % printEvery === 0) {
      printed++;
      // Synchronous writes: console.log() to a pipe is async, so the
      // process.exit(0) below used to truncate a big run's tail (a piped
      // --snapshot 20000 printed a random 1253–7197 of 9999 frames, and an
      // async drain-wait can't work here — execution would fall through
      // into interactive mode before the callback fires). writeSync
      // completes before returning, so the exit can't cut output short.
      // A closed pipe (e.g. `| head`) makes writeSync throw EPIPE — Node
      // ignores SIGPIPE, so the classic silent death never happens and the
      // run instead dies with a stack trace. Exit quietly, like any Unix
      // filter would; anything else still throws.
      try {
        fs.writeSync(1, `--- frame ${ticks} score=${game.score} mode=${game.mode} y=${game.y.toFixed(1)} obstacles=${game.obstacles.length}\n${game.render({ color })}\n`);
      } catch (err) {
        if (err && err.code === 'EPIPE') process.exit(0);
        throw err;
      }
    }
  }
  process.exit(0);
}
