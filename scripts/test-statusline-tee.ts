// Tests scripts/statusline-tee.ts in a throwaway home folder (never the real ~/.claude-sync).
//
//   node scripts/test-statusline-tee.ts
//
// 1. passthrough: the renderer gets the exact stdin bytes, and its output comes back unchanged
// 2. a missing renderer still prints a placeholder, so the bar never hides
// 3. push throttle: rate_limits + push.json -> the stamp is written; a second run inside the minute
//    leaves it alone; no push.json, or CLAUDE_SYNC_NO_PUSH, -> no stamp at all
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const tee = join(dirname(fileURLToPath(import.meta.url)), 'statusline-tee.ts');
const home = mkdtempSync(join(tmpdir(), 'tee-test-'));
const syncDir = join(home, '.claude-sync');
const stamp = join(syncDir, 'push-spawn.stamp');

// A fake renderer that echoes its stdin behind a marker, including a non-ASCII glyph and an OSC 8 escape.
const renderer = join(home, 'fake-statusline.js');
writeFileSync(renderer, `let s='';process.stdin.on('data',c=>s+=c).on('end',()=>process.stdout.write('\\u001b]8;;x\\u0007⌛ '+s+'\\n'))`);

// Run the tee as Claude Code would: session JSON on stdin, home redirected (os.homedir reads USERPROFILE on Windows, HOME elsewhere).
const run = (input: string, env: Record<string, string> = {}) =>
  spawnSync(process.execPath, [tee], {
    input, encoding: 'utf8',
    env: { ...process.env, USERPROFILE: home, HOME: home, CLAUDE_SYNC_STATUSLINE: renderer, CLAUDE_SYNC_NO_PUSH: '', ...env },
  }).stdout;

try {
  const session = JSON.stringify({ session_id: 'tee-test', rate_limits: { five_hour: { used_percentage: 12, resets_at: 1 } } });

  // 1. passthrough (no push.json yet, so no push either)
  assert.equal(run(session), `\u001b]8;;x\u0007⌛ ${session}\n`);
  assert.equal(existsSync(stamp), false, 'no push.json: no push');
  console.log('passthrough ok');

  // 2. missing renderer
  assert.equal(run(session, { CLAUDE_SYNC_STATUSLINE: join(home, 'nope.js') }), 'status\n');
  assert.equal(run('not json'), `\u001b]8;;x\u0007⌛ not json\n`, 'bad JSON still renders');
  console.log('fallbacks ok');

  // 3. push throttle. The URL refuses connections, so the background push fails harmlessly.
  mkdirSync(syncDir, { recursive: true });
  writeFileSync(join(syncDir, 'push.json'), JSON.stringify({ url: 'http://127.0.0.1:9', token: 'test' }));
  run(session, { CLAUDE_SYNC_NO_PUSH: '1' });
  assert.equal(existsSync(stamp), false, 'kill switch: no push');
  run(JSON.stringify({ session_id: 'tee-test' }));
  assert.equal(existsSync(stamp), false, 'no rate_limits: no push');
  run(session);
  assert.equal(existsSync(stamp), true, 'first push claims the minute');
  const claimed = statSync(stamp).mtimeMs;
  run(session);
  assert.equal(statSync(stamp).mtimeMs, claimed, 'second run inside the minute: throttled');
  console.log('push throttle ok');

  console.log('TEST-STATUSLINE-TEE PASS');
} finally {
  try { rmSync(home, { recursive: true, force: true }); } catch {}   // the detached push child may still hold a file briefly
}
