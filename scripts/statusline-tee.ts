// Statusline tee: the claude-sync usage push, independent of whatever draws the status bar.
//
// Claude Code gives the plan usage numbers (rate_limits) only to the statusline command, never to
// hooks (HANDOFF-cloudflare.md, "Statusline payload"). So this script *is* the statusline command, set in
// ~/.claude/settings.json → statusLine.command, and it splits the input like a plumbing tee:
//
//   1. read the session JSON Claude Code writes to stdin
//   2. push branch: at most once a minute, start push-usage.ts in the background with the
//      rate_limits (it sends only if the numbers changed; see scripts/push-usage.ts#statusline mode)
//   3. render branch: run the real statusline program with the same stdin, print what it prints
//
// The renderer is ~/.claude/statusline.js unless CLAUDE_SYNC_STATUSLINE names another file.
// Kill switch for the push: CLAUDE_SYNC_NO_PUSH=1. Nothing here may throw or block, or the bar hides.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PUSH_THROTTLE_MS = 60_000;                                       // one push spawn per minute, shared by all sessions
const syncDir = path.join(os.homedir(), '.claude-sync');
const pushScript = path.join(import.meta.dirname, 'push-usage.ts');    // sibling file, so the repo can live anywhere
const renderer = process.env.CLAUDE_SYNC_STATUSLINE || path.join(os.homedir(), '.claude', 'statusline.js');

// Push branch. Moved here unchanged from ~/.claude/statusline.js (it lived there 2026-12-14 → 12-15).
// The throttle is the mtime of push-spawn.stamp: one stat() per tick keeps the render path cheap.
function pushUsage(session: { rate_limits?: unknown; session_id?: unknown }) {
  try {
    if (process.env.CLAUDE_SYNC_NO_PUSH || !session?.rate_limits) return;   // no usage numbers (API key, Bedrock): nothing to send
    const stamp = path.join(syncDir, 'push-spawn.stamp');
    let lastSpawnMs = 0;
    try { lastSpawnMs = fs.statSync(stamp).mtimeMs; } catch {}
    if (Date.now() - lastSpawnMs < PUSH_THROTTLE_MS) return;           // pushed within the last minute
    if (!fs.existsSync(path.join(syncDir, 'push.json'))) return;       // push not set up on this machine
    fs.writeFileSync(stamp, '');                                       // claim this minute before spawning
    spawn(process.execPath, [pushScript, 'statusline', JSON.stringify(session.rate_limits), String(session.session_id || 'unknown')],
      { detached: true, stdio: 'ignore', windowsHide: true })
      .on('error', () => {})                                           // a failed spawn reports later, outside this try
      .unref();                                                        // don't hold the statusline open for it
  } catch {}
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => (raw += chunk));
process.stdin.on('end', () => {
  try { pushUsage(JSON.parse(raw)); } catch {}                         // bad JSON: skip the push, still render

  // Render branch: hand the renderer the exact bytes we received and pass its output straight
  // through (as a Buffer, so OSC 8 links and emoji survive untouched).
  const rendered = spawnSync(process.execPath, [renderer], { input: raw, windowsHide: true, timeout: 10_000 });
  if (rendered.stdout?.length) process.stdout.write(rendered.stdout);
  else process.stdout.write('status\n');                               // renderer missing or failed: a placeholder keeps the bar visible
});
