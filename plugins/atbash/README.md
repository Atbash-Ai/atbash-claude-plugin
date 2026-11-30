# Atbash Safety

Atbash checks each Claude Code tool call against your organization's Atbash policy before it runs, and blocks or holds the calls the policy does not allow.

## Install

```text
/plugin install atbash --marketplace Atbash-Ai/atbash-claude-plugin
```

On Claude Code before 2.1.275, add the marketplace first:

```text
/plugin marketplace add Atbash-Ai/atbash-claude-plugin
/plugin install atbash@atbash-ai
```

Then ask Claude Code to set up Atbash. The `atbash-setup` skill gives you a Connect Atbash link; you approve the new agent in your browser.

## What it runs

- **A `PreToolUse` hook on every tool call** (`hooks/hooks.json`): `node "${CLAUDE_PLUGIN_ROOT}/runtime/pre-tool-use.cjs"`. It runs the committed runtime in `runtime/`, which bundles the Atbash SDK (`@atbash/sdk`, published on npm) and its native modules (`runtime/native/<platform>/atbash.node`, the SDK's own builds; `runtime/manifest.json` records their SHA-256). If the hook cannot reach a decision, it blocks the call.
- **Two skills**, `atbash-setup` and `atbash-manage`, which run the plugin's setup helper (`runtime/control.cjs`) to onboard, check or change an agent.

It installs no MCP server and no long-running service.

## What it sends, and where

- **To the Atbash service (`https://atbash.ai`), for each tool call it checks:** the tool name, the tool's arguments (for example the shell command or file path), and minimal context: the source (`claude-code`), the workspace folder's name, the permission mode, and the model when Claude Code provides it. The SDK redacts known secret formats before sending. The request is signed with the agent's key; the key itself is never sent. Atbash records the call and its verdict for your organization's dashboard.
- **During setup and management:** the requests that create or change the agent, which you approve in your browser on atbash.ai.
- **Not sent:** the conversation transcript, file contents the tool call does not include, or the agent's private key.
- **Stored on your machine:** the agent's credentials and profile under `~/.config/atbash/` (owner-only permissions). The plugin denies tool calls that would read or change that folder, apart from the setup plan step it documents.

Privacy and data processing: https://atbash.ai/privacy (currently the Data Processing Addendum to the Atbash Terms of Use). Terms: https://atbash.ai/terms.

## More

Configuration, decision behavior, limits and building from source: see the [repository README](https://github.com/Atbash-Ai/atbash-claude-plugin#readme). Report problems at https://github.com/Atbash-Ai/atbash-claude-plugin/issues.
