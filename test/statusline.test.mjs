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

test('a null or non-object payload falls back to defaults instead of crashing', () => {
  // `null` is valid JSON, so it survived the parse guard and then died on
  // `d.model` (exit 1, blank statusline). Same for a non-string model,
  // which printed "[object Object]", and for control characters in a
  // name/dir, which must not smuggle escape sequences into the terminal.
  for (const input of ['null', '42', '"hi"', '[1,2]', 'true']) {
    const r = run(input);
    assert.equal(r.status, 0, `input ${input} must exit 0`);
    assert.equal(r.stderr, '', 'no stack trace may leak onto stderr');
    assert.ok(r.stdout.includes('Claude'), 'the model fallback must still print');
  }
  const obj = run(JSON.stringify({ model: { display_name: { nested: 'x' } }, cwd: '/home/abel/limitles' }));
  assert.equal(obj.status, 0);
  assert.ok(obj.stdout.includes('Claude | limitles'), 'a non-string model must fall back, not print [object Object]');
  const esc = run(JSON.stringify({ model: { display_name: '\x1b[31mEVIL' }, cwd: '/tmp/\x1b[32mgreen' }));
  assert.equal(esc.status, 0);
  assert.ok(!esc.stdout.includes('\x1b[31m') && !esc.stdout.includes('\x1b[32m'),
    'payload escape sequences must be stripped, not passed to the terminal');
});

test('empty fields fall through the fallback chain instead of printing blanks', () => {
  // Only the happy path and the crash paths were pinned: an empty
  // display_name must fall back to "Claude" (not print a blank model),
  // and an empty current_dir must fall through to cwd (not blank the
  // dir). Windows paths split on backslashes the same way.
  const empty = run(JSON.stringify({
    model: { display_name: '' },
    workspace: { current_dir: '' },
    cwd: 'C:\\Users\\abel\\limitles',
  }));
  assert.equal(empty.status, 0);
  assert.ok(empty.stdout.includes('Claude | limitles'),
    'empty model/dir must fall back, Windows cwd must give its last segment: ' + empty.stdout);
  // current_dir wins over cwd when both are present.
  const both = run(JSON.stringify({
    workspace: { current_dir: '/home/abel/from-workspace' },
    cwd: '/home/abel/from-cwd',
  }));
  assert.ok(both.stdout.includes('from-workspace') && !both.stdout.includes('from-cwd'),
    'workspace.current_dir must take precedence over cwd');
  // A trailing slash must not blank the dir: the last real segment is
  // still the directory name. A bare root has no segment and prints
  // the model alone, with no dangling separator.
  const trailing = run(JSON.stringify({ cwd: '/home/abel/limitles/' }));
  assert.ok(trailing.stdout.includes('Claude | limitles'),
    'a trailing slash must keep the last dir segment: ' + trailing.stdout);
  const root = run(JSON.stringify({ cwd: '/' }));
  assert.equal(root.status, 0);
  assert.ok(root.stdout.includes('Claude  ') && !root.stdout.includes('Claude |'),
    'a root dir must print the model alone, no dangling separator: ' + root.stdout);
});

test('an oversized payload is capped, not accumulated without bound', () => {
  // Stdin used to accumulate unbounded: a broken or hostile payload
  // could grow memory until the statusline died. Past the cap the
  // truncated text fails JSON.parse and the defaults print instead.
  const huge = JSON.stringify({
    model: { display_name: 'Opus' },
    pad: 'x'.repeat(2_000_000),
  });
  const r = run(huge);
  assert.equal(r.status, 0, 'an oversized payload must still exit 0');
  assert.equal(r.stderr, '', 'no stack trace may leak onto stderr');
  assert.ok(r.stdout.includes('Claude') && !r.stdout.includes('Opus'),
    'past the cap the defaults must print, not the oversized payload: ' + r.stdout);
});

console.log(`\n${passed} tests passed 📟`);
