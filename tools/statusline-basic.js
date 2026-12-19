// Minimal Claude Code statusline with a clickable Clawd that launches the game.
//
// In ~/.claude/settings.json:
//   "statusLine": { "type": "command", "command": "node <ABSOLUTE PATH>/tools/statusline-basic.js" }
//
// Already have a statusline? Just splice the three CRAB lines into yours.
let raw = '';
// The payload is a few hundred bytes of JSON; anything past a megabyte
// is not a statusline payload, and accumulating it unbounded would let
// a broken or hostile stdin grow memory until the statusline dies.
// Past the cap, stop appending — the truncated text fails JSON.parse
// and the defaults print, which is the right degraded behavior.
process.stdin.on('data', (c) => { if (raw.length < 1e6) raw += c; });
process.stdin.on('end', () => {
  let d = {};
  try { d = JSON.parse(raw); } catch { /* fall back to defaults */ }
  // Valid JSON is not necessarily an object: `null` parses fine, then
  // `d.model` threw and blanked the statusline. Anything that is not a
  // plain object is just the defaults.
  if (!d || typeof d !== 'object' || Array.isArray(d)) d = {};
  // The payload is untrusted input: a non-string dir used to crash the
  // statusline with `.split is not a function` (exit 1, blank line in
  // Claude Code), and a non-string model printed "[object Object]".
  // Only a string is a name/directory; anything else is absent. Control
  // characters are stripped too, so a crafted name or directory cannot
  // smuggle its own escape sequences into the terminal.
  const str = (v) => (typeof v === 'string' ? v.replace(/[\x00-\x1f\x7f]/g, '') : '');
  const model = str(d.model && d.model.display_name) || 'Claude';
  // filter(Boolean) before pop(): a trailing slash ("/home/abel/limitles/")
  // otherwise makes the last segment empty and the dir silently vanishes
  // from the line; a bare root ("/") has no segment and stays absent.
  const dir = (str(d.workspace && d.workspace.current_dir) || str(d.cwd)).split(/[\\/]/).filter(Boolean).pop();

  // CRAB: ctrl+click to play (requires the clawd:// protocol, see tools/install-protocol.ps1)
  const ORANGE = '\x1b[38;2;217;119;87m', DIM = '\x1b[2m', RESET = '\x1b[0m';
  const link = (t, u) => '\x1b]8;;' + u + '\x07' + t + '\x1b]8;;\x07';
  const crab = link(ORANGE + '▐▛▜▌' + RESET + DIM + ' play' + RESET, 'clawd://play');

  process.stdout.write([model, dir].filter(Boolean).join(' | ') + '  ' + crab);
});
