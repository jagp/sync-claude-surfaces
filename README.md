# claude-sync

claude-sync is a small MCP server that gives every Claude surface you use a shared log. Claude Code, claude.ai on the web, the desktop and mobile apps, and Cowork all read and write the same SQLite database at `%USERPROFILE%\.claude-sync\sync.db`. A decision made in one place is then visible everywhere else.

It exposes three tools: `register` (announce the current surface and project, get back the recent log), `who` (list recently active surfaces), and `log` (record decisions). Claude Code talks to it over stdio. claude.ai reaches the same server over HTTP through a Cloudflare tunnel that runs on your PC.

## Quick start

```powershell
npm install
powershell -ExecutionPolicy Bypass -File scripts\install.ps1   # registers with Claude Code, adds CLAUDE.md block
powershell -ExecutionPolicy Bypass -File scripts\tunnel.ps1    # starts HTTP server + tunnel, prints connector URL
```

Optional: `scripts\autostart.ps1` runs the tunnel at logon (per-user Scheduled Task, no admin). `scripts\autostart.ps1 -Remove` undoes it.

## Add it to claude.ai

1. Copy the URL printed by `tunnel.ps1`. It is also saved to `%USERPROFILE%\.claude-sync\connector-url.txt` and looks like `https://<random>.trycloudflare.com/mcp/<token>`.
2. In claude.ai, open **Settings -> Connectors -> Add custom connector** and paste the URL.
3. You add the connector once per account. It then works on web, desktop, and the mobile apps, and in Cowork.

Paste this line into each claude.ai Project's instructions:

> On the first turn, call claude-sync `register` (surface: claude-ai) then read the returned log; before the chat ends, call `log` with decisions made in this chat.

## Security

The connector URL contains the secret token. Anyone who has the URL can read and write your log, so do not share it. To rotate the token, stop the server, delete `%USERPROFILE%\.claude-sync\token`, and run `tunnel.ps1` again. Then update the connector in claude.ai with the new URL. If you set `SYNC_TOKEN` in the environment, it overrides the file.

## Limitations

- The quick-tunnel URL changes every time cloudflared restarts, for example after a reboot. You must update the connector each time. To get a stable URL, use a named Cloudflare tunnel (needs a Cloudflare account and domain) or host the server on a VPS.
- The PC must be on and the tunnel running for claude.ai to reach the server. Claude Code (stdio) works without the tunnel.
