// Tests for tools/statusline-basic.js — the Claude Code statusline.
// It reads a JSON payload on stdin and prints one status line, so it can
// be exercised with spawnSync and a piped input string. Run: npm test
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const TOOL = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'statusline-basic.js');

let passed = 0;
function test(name, fn) {
  fn();
  console.log('  ok - ' + name);
  passed++;
}

function run(input) {
  return spawnSync(process.execPath, [TOOL], { encoding: 'utf8', input });
}

test('a normal payload prints model, dir, and the crab link', () => {
  const r = run(JSON.stringify({ model: { display_name: 'Opus' }, workspace: { current_dir: '/home/abel/limitles' } }));
  assert.equal(r.status, 0);
  assert.ok(r.stdout.includes('Opus | limitles'), 'model and last dir segment must print');
  assert.ok(r.stdout.includes('clawd://play'), 'the crab must link to the clawd:// protocol');
  assert.ok(r.stdout.includes('▐▛▜▌'), 'the crab art must print');
});

test('a non-string dir must not crash the statusline', () => {
  // A malformed payload used to die with `.split is not a function`
  // (exit 1, blank statusline in Claude Code); only a string is a
  // directory, anything else is absent.
  for (const payload of [
    { workspace: { current_dir: 123 } },
    { cwd: true },
    { workspace: { current_dir: { nested: 'x' } } },
    { cwd: ['/home/abel'] },
  ]) {
    const r = run(JSON.stringify(payload));
    assert.equal(r.status, 0, `payload ${JSON.stringify(payload)} must exit 0`);
    assert.equal(r.stderr, '', 'no stack trace may leak onto stderr');
    assert.ok(r.stdout.includes('Claude'), 'the model fallback must still print');
  }
});

test('malformed JSON and empty input fall back to defaults', () => {
  for (const input of ['not json{', '', '{"model":']) {
    const r = run(input);
    assert.equal(r.status, 0, `input ${JSON.stringify(input)} must exit 0`);
    assert.ok(r.stdout.includes('Claude'), 'the model fallback must still print');
  }
});

console.log(`\n${passed} tests passed 📟`);
