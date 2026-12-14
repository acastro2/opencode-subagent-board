# opencode-subagent-board

Shows the subagents of the current session in the OpenCode TUI sidebar. While a subagent runs, a scanner bar moves. Each subagent gets a two-line row with its agent, model, elapsed time, tokens and cost. Finished rows slowly dim.

## Install

Add it to `plugins` in `~/.config/opencode/opencode.jsonc`:

```jsonc
"plugins": ["acastro2/opencode-subagent-board#v0.1.0"]
```

OpenCode fetches the package and loads `./tui` in the TUI. Nothing else to install.

## Files

- `index.js`: server part. It does nothing; it is there so the package loads.
- `tui.js`: the board, drawn into the `sidebar.content` slot.
- `logic.js`: pure data shaping and colours, no renderer.

Debug log: `/tmp/opencode-subagent-board.log`.
