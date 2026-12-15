# Cloudflare migration: questions decided without asking

Jared, 2026-12-14: "move forward with the cloudflare integration as discussed ... questions only, ask internally and save key ones to a log". Each entry is a question `HANDOFF-cloudflare.md` left open, the answer chosen, and why. Overturn any of them and the code follows.

| # | Question | Decided | Why |
|---|---|---|---|
| Q1 | Name and shape of the 4th tool? | `usage`, no input, `readOnlyHint: true`. Returns `{ five_hour: {pct, resets_at} \| null, seven_day: {pct, resets_at} \| null, as_of, source }`. `resets_at` is ISO 8601 UTC from both sources. `pct` is 0-100 with one decimal. | It matches the handoff shape. The statusline sends epoch seconds and the endpoint sends ISO, so the tool normalizes to one format for the widget. |
| Q2 | Allow the 4th tool despite the CLAUDE.md "resist a fourth" rule? | Yes. The rule is now "three tools plus the read-only `usage` feed". | The three tools see daily use (`register` 123, `log` 349 since 10-25), and the widget can only call a read-only tool. |
| Q3 | A separate `PUSH_TOKEN` for `/push`? | Yes. It's sent as `Authorization: Bearer`, never in the URL. | The connector URL is pasted into claude.ai and shouldn't be able to write usage. |
| Q4 | Keep a local stdio fallback? | Keep the code (`src/stdio.ts`, `src/http.ts`, local SQLite) working and tested, but point Claude Code at the remote server. | Reversible: `scripts/install.ps1` restores stdio in one command. Running both at once would split the log. |
| Q5 | Which statusline copy is canonical? | `~/.claude/statusline.js` (the one that runs) gets a ~10-line hook that spawns `scripts/push-usage.ts` detached. The logic stays in this repo. The claude-tui-dashboard repo is untouched. | `activate-dashboard` redeploys over the live file, so a small hook is cheap to re-add. Syncing the dashboard repo is a separate decision for Jared. A backup is saved next to it. **Overturned 2026-12-15 (Jared: "yes build the statusline tee"): the hook moved out of `statusline.js` into `scripts/statusline-tee.ts`, which is now `statusLine.command` and runs any renderer underneath it.** |
| Q6 | History or latest-only for snapshots, and how to merge? | Latest only: one row in `usage_snapshots`, merged by a single SQL statement (`src/store.ts#UPSERT_USAGE`). An absent window keeps the stored one. Within the same window (reset times less than 1 h apart) the max pct wins. A later reset replaces the window; an earlier one is ignored. An older `as_of` gets 409. *(Revised in review: the first design merged in JS and lost windows under concurrent pushes.)* | YAGNI on history. Usage only grows inside a window, so max-wins makes stale sessions harmless and the merge order-independent. |
| Q7 | How to import `sync.db` safely? | `VACUUM INTO` snapshot, then staging tables in D1, then set-based merges. Strings travel hex-encoded and long text in 20 KB chunks. Identical rows are kept (the k-th copy is inserted while D1 holds fewer than k). Re-runs are idempotent, so the delta can be imported after cutover. *(Revised in review: quoted literals failed on NUL, `BEGIN TRANSACTION`, large rows and expression depth.)* | Open sessions keep writing locally until they restart. |
| Q8 | How to switch Claude Code? | `claude mcp remove` / `claude mcp add --transport http`, only after the remote smoke test passes. | Running sessions rewrite `~/.claude.json`, so a hand edit could be clobbered. |
| Q9 | Poll cadence and stale guard? | The Scheduled Task runs every 10 min, hidden (`conhost --headless`). It skips when a statusline push landed in the last 10 min, when `expiresAt` has passed, or on a 401. It never refreshes the token. | This follows handoff decision 3. |
| Q10 | Retire `tunnel.ps1` / `autostart.ps1`? | No. They stay until Jared OKs removal; the README marks them legacy. **Overturned 2026-12-15: Jared said "yes delete them"; both are deleted.** | The handoff requires his OK. |
| Q11 | Commit? | No commit. The work stays in the working tree on `feature/cloudflare-worker`. | "Commit only when he asks." |

| Q12 | `sync.jagp.me` returns `403` with `cf-mitigated: challenge` to every non-browser client, and `https://jagp.me/` does too. Do we work around it with a `*.workers.dev` URL? | No. This is a **blocker**: production stays unreachable until the zone allows the subdomain. The wrangler token has only `zone (read)` and can't read or change security settings. A workers.dev URL would change the connector URL that gets pasted into claude.ai once. | The zone's security config belongs to Jared. If the cause is Bot Fight Mode (free plan), a WAF skip rule can't exempt one hostname, and the choice becomes "turn Bot Fight Mode off" or "use workers.dev". |
| Q13 | What does `usage.as_of` mean? | The time of the last accepted push, not the time the numbers last changed. A push whose windows were all ignored still advances it. | Refusing such pushes would also refuse a session confirming unchanged numbers. Accepted as a known nit. |
| Q14 | Bounds on reset times? | `five_hour` up to 6 h ahead, `seven_day` up to 8 days ahead, both up to 8 days in the past. `as_of` must be from 8 days ago to 5 min ahead. | One bad far-future reading would otherwise pin a window, because the merge ignores earlier resets. |
| Q15 | When does a statusline push silence the poll? | Only when the server kept that push's numbers, within 1 point per window. | The statusline sends whole percents and the endpoint sends decimals. A stale session is off by much more than 1 point. |
| Q16 | Lone UTF-16 surrogates in tool input? | Replaced with U+FFFD (`toWellFormed`) before storing. | node:sqlite and D1 encode them differently, so the backends would disagree. node:sqlite already stored U+FFFD, so v1 bytes are unchanged. |
| Q17 | Weak local token? | `src/http.ts` refuses to start with a token under 32 characters and never prints the token. | A blank token file let `/mcp/` match it. The token file is now the production secret. |

## Blocker (2026-12-14) — RESOLVED 2026-12-14 23:03
Jared: "I turned off Bot Fight Mode on jagp.me". After that, `/health` returned 200, the production smoke test passed, and a real poll push returned 200. Claude Code was then switched to `https://sync.jagp.me/mcp/<token>`.

Original note:
`sync.jagp.me` is deployed, but the `jagp.me` zone challenges every non-browser request (403, `cf-mitigated: challenge`), so claude.ai, Claude Code and the push from cog all get 403. Fix it in the Cloudflare dashboard → jagp.me → Security:
- If **Security → Settings → Bot Fight Mode** is on: turn it off. On the free plan it can't be skipped per hostname.
- Else, if a **WAF custom rule** or **Security Level: I'm under attack** is the cause: add a custom rule `(http.host eq "sync.jagp.me")` → **Skip** (all remaining custom rules, rate limiting, managed rules, Super Bot Fight Mode), or lower the security level.
- Check: `curl -s -o /dev/null -w "%{http_code}" https://sync.jagp.me/health` should print `200`.

## Only Jared can do these
- ~~Clear the zone challenge for `sync.jagp.me`~~ (done 2026-12-14: Bot Fight Mode off).
- Add the custom connector in claude.ai (Settings → Connectors). The URL is in `%USERPROFILE%\.claude-sync\connector-url.txt`, and it contains the secret.
- Build the iPhone widget in a claude.ai chat (iphone-widget-builder) once the connector works.
- Decide whether the claude-tui-dashboard repo's statusline should get the same hook.
- ~~Approve deleting `scripts/tunnel.ps1` and `scripts/autostart.ps1`, and approve a commit.~~ (Committed 2026-12-14. Deletion approved 2026-12-15, Jared: "yes delete them".)
