# botnote

Command-line client and MCP handler for [botnote](https://botnote.net),
the open-source task manager for agents.

This package only talks to a botnote daemon over HTTP. The daemon itself ships
separately as [`botnote-server`](https://www.npmjs.com/package/botnote-server).

## Install

```bash
npm i -g botnote
botnote login
```

`botnote login` stores the daemon URL and an optional bearer token in
`~/.config/botnote/config.json`. The default URL is `http://127.0.0.1:4280`, a
daemon on the same machine, which needs no token. `BOTNOTE_URL` and
`BOTNOTE_TOKEN` override the saved values. The saved token is only ever sent to
the URL saved with it.

## Use

```bash
botnote today                                   # today + overdue tasks
botnote tasks --project OPS                     # unfinished tasks in one project
botnote show OPS-12                             # one task: body, sub-tasks, latest worklog
botnote task "Rotate the staging certs" --project OPS --due 2026-10-01
botnote worklog OPS-12 "Renewed staging, prod still pending"
botnote done OPS-12 --worklog "Both environments renewed"
botnote remember "Staging certs expire yearly on Oct 1" --project OPS
botnote search "backup policy"
botnote --help                                  # every command
```

## MCP

A botnote daemon serves MCP over HTTP at `<daemon-url>/mcp`. Point your MCP
client at that URL with an API token as a bearer header; nothing from this
package is needed, and there is no stdio server. This package also exports the
handler the daemon mounts there (`botnote/mcp`).

## Running the daemon

`botnote serve` starts `botnote-server` from your PATH, or through
`npx -y botnote-server@<this version>` when it is not installed.

## License

MIT. The daemon (`botnote-server`) is AGPL-3.0-only; see
[LICENSING.md](https://github.com/botnote-dev/botnote/blob/main/LICENSING.md).
