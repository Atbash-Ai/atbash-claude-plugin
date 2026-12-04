---
name: atbash-setup
description: Set up, connect, verify, troubleshoot, or switch the Atbash Safety profile for Claude Code. Use when the user wants to sign up for Atbash, connect an existing Atbash agent, create a new agent, check setup progress, or repair local plugin configuration.
---

# Atbash Setup

Use the bundled control helper for onboarding. Keep private keys outside the conversation and outside tool arguments. The catch-all `PreToolUse` hook continues to enforce Atbash independently of this skill.

## Start or resume setup

Run the helper through this skill's `scripts/atbash-control.mjs` launcher, using the absolute skill directory:

```text
node "<skill-directory>/scripts/atbash-control.mjs" setup start --host claude
```

Until setup activates a profile, the hook allows only these setup steps and denies everything else with "Atbash is not set up yet". Run each helper command as one plain command in exactly this form: no `cd`, `&&`, `;`, pipes, redirection, environment-variable prefixes, or command substitution, and no `--service` option. Commands in any other form are denied.

Atbash's own setup steps, in exactly that form, are not judged by an agent's policy, even when an agent is already configured: loading this skill, `setup check --host claude`, `setup start` and `setup start --existing use`, and, for the job `setup start` created, `setup inspect`, writing the plan and `setup plan`, `setup continue` and `setup cancel`. A strict or jailed existing agent therefore cannot block setup, and setup behaves the same on every try. These are judged by the configured agent's policy: `setup start --existing new` while that agent is ready (it is exempt while the agent is jailed, not registered, or misconfigured, and runs when the judge answers that the agent is deactivated); the job's later steps (the plan write, `setup plan`, `inspect`, `continue` and `cancel`) whenever that agent is ready at the time of the step, so a job started while it was jailed is judged once it is ready again, and a job a ready agent's policy approved with `--existing new` is judged by that policy throughout; an expired or already activated job; and anything for a management job, which belongs to the `atbash-manage` skill. The helper refuses a management job in a `setup` command.

### An agent is already configured

When the host already has an agent, `setup start` changes nothing about it and returns `nextAction: "CHOOSE_EXISTING"` with `existing` (its organization, network and public key, or `source: "legacy"` for a key from an earlier configuration), that agent's `agentStatus`, and the hook check (`hook`). Tell the user which agent is configured and its status, and when `hook.removedStale` is not empty, that you removed those stale Atbash hook entries and Claude Code must be restarted (see **Check the hook**). Then ask which they want:

- **Use the existing agent and continue:** run `setup start --host claude --existing use`. It returns the agent's `agentStatus` and the hook check (`hook`).
  - `nextAction: "DONE"`: the agent is ready. Finish as for `DONE` below.
  - `nextAction: "EXISTING_NOT_READY"` (with `choices: ["new"]`): the agent was kept but is not ready, so setup is not finished. Report `agentStatus.state` (for example `agent_jailed`) and offer two ways on: onboard a new agent (`--existing new`), or fix this agent in the Atbash dashboard. Do not report setup as finished.
- **Do a new onboarding:** run `setup start --host claude --existing new` and continue with the steps below. The existing agent stays selected until the new one is activated, and its key is kept. If the existing agent is ready, its own policy judges this command and may block it; report the denial as it is. A deactivated agent cannot block it: the status check reports such an agent as ready, the judge answers that it is deactivated, and the setup steps run anyway (every other call is still refused until the new agent is activated or the old one is reactivated in the dashboard). If `existing.environmentOverride` is true, tell the user that `ATBASH_AGENT_KEY` or `ATBASH_ORG_NAME` is set and must be removed for the new agent to be used.

Ask the question in the conversation if a question tool is denied. Never choose for the user.

The result contains a public `verificationUri`, verification code, opaque job ID, and `planPath`. Show the URL and code to the user and ask them to complete wallet verification in **Connect Atbash**, then come back to the conversation. Never read, list, search, `cd` into or otherwise name the Atbash configuration directory (`~/.config/atbash/`, or `$ATBASH_CONFIG_DIR` when set) or anything in it, including `config.json` and key files: the hook denies any such call locally, and everything setup needs comes from the helper's own output. Writing the plan to `planPath` and passing it to `setup plan` are the only exceptions.

Inspect progress with `setup inspect <job-id>` through the same launcher. Follow `nextAction`:

- `OPEN_BROWSER`: the user completes sign-in and wallet verification in the provided page.
- `PREPARE_PLAN`: use discovery to build a non-secret plan JSON containing only `actions`. Write it with the Write tool to the job's `planPath` (the only location the helper accepts), then run `setup plan <job-id> --input "<planPath>"` (keep the quotes: on Windows the path has backslashes).
- `REVIEW_IN_BROWSER`: the user reviews and signs the exact proposal in Connect Atbash. Do not approve it for them.
- `WAIT`: inspect again after the returned poll interval; do not poll after expiry.
- `ACTIVATE`: run `setup continue <job-id>` to decrypt the delivered key locally and activate the profile.
- `RECOVER`: report completed and failed steps. Any replacement mutation requires a new setup or management session and approval.
- `DONE`: `setup continue` already reports the new agent's `agentStatus`. Report setup as finished only when `nextAction` is `DONE` and `agentStatus.state` is `ready`. A session `status` of `completed` alone does not mean the profile is active. Do not run another command to check status, and do not read the plan file back (the helper deletes it on activation): from this point every other tool call is judged under the new agent's policy, and a blocked call can jail the agent. To confirm enforcement, make one harmless call that fits the agent's purpose, such as reading a file in the workspace with the Read tool rather than a shell command, after the hook check under **Check the hook**.

For a new setup, the plan normally contains `create_account` when missing, `create_organization` when missing, `activate_free_plan` when no subscription exists, then `create_agent` with `keySource: "generate_in_browser"`. Use only values the user supplied or explicitly chose. Do not invent organization names, organization descriptions, purposes, risks, or agent names; ask for any that are missing before building the plan.

### Plan format

A plan is `{"actions": [...]}` with the actions in the order below. There are no other top-level fields. Every action carries its own `"network"` (`"public"` or `"private"`), and all actions in one plan use the same network. Use a network listed in discovery's `availableNetworks`, which names the networks this Atbash deployment serves: when it lists only one, use it without asking; when it is absent, ask the user. Use exactly these fields:

| Action                | Include when                               | Fields                                                                                                                                                                                   |
| --------------------- | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create_account`      | discovery shows no account on that network | `type`, `network`                                                                                                                                                                        |
| `create_organization` | the organization does not exist yet        | `type`, `network`, `name` (2–64 letters, digits, `.`, `_`, or `-`), `description` (1–280 characters)                                                                                     |
| `activate_free_plan`  | the organization has no subscription       | `type`, `network`, `organization` (the organization's name)                                                                                                                              |
| `create_agent`        | always, for a new agent                    | `type`, `network`, `organization`, `name` (up to 80 characters), `purpose` (up to 280), `risk` (`low`, `medium`, `high`, or `critical`), `keySource` (`"generate_in_browser"`), `policy` |

For example, a new user on a deployment that serves only the private network:

```json
{
  "actions": [
    { "type": "create_account", "network": "private" },
    {
      "type": "create_organization",
      "network": "private",
      "name": "acme_ai",
      "description": "Acme agents"
    },
    { "type": "activate_free_plan", "network": "private", "organization": "acme_ai" },
    {
      "type": "create_agent",
      "network": "private",
      "organization": "acme_ai",
      "name": "claude dev",
      "purpose": "Coding assistant for the Acme repository",
      "risk": "medium",
      "keySource": "generate_in_browser",
      "policy": { "preset": "developer", "version": 1 }
    }
  ]
}
```

Activate the Free plan on the same network as the rest of the plan. If the dashboard answers that the Free plan is available only on the public network, that deployment keeps Free on public: a private organization there needs a paid plan first, so suggest the public network or a plan from the dashboard. If the helper rejects the plan, its error names the action number and the field to fix; correct that field, write the whole plan again, and resubmit it.

Give every new agent a starting policy by adding `"policy": { "preset": "<preset>", "version": 1 }` to its `create_agent` action. Choose the preset from the agent's purpose: `developer` for coding work (the usual choice for Claude Code), `devops` for infrastructure, deployment, or operations work, and `full_baseline` when the user asks for the strictest protection. Tell the user which preset you suggested and that they can switch it on the Connect Atbash review page before approving; the policy they approve is created as the organization policy "<agent name> Policy" and can be fine-tuned later under Policies in the dashboard. If the user wants a different preset before review, resubmit the plan with it.

## Check the hook

Claude Code runs the Atbash hook from the installed plugin itself (`hooks/hooks.json`), so there is nothing to register. What can be wrong is a hook in the user's Claude Code settings that names an Atbash runtime by its path: after an update it runs an older version, or a file that no longer exists. Every `setup start` result (including `CHOOSE_EXISTING`), `setup check`, a `setup continue` that reaches `DONE`, and the result of `profile connect` each check the active settings file (`~/.claude/settings.json`, or `$CLAUDE_CONFIG_DIR/settings.json`) and return what they found as `hook`. The helper:

- removes Atbash entries that point to an older or missing plugin runtime (`hook.removedStale` lists them);
- keeps every other hook and setting as it was;
- verifies that the installed plugin's own hook points to an existing runtime file (`hook.verified`);
- reports whether the settings file disables the plugin (`hook.pluginEnabled` is `false`) or turns every hook off (`hook.hooksDisabled`);
- checks the project's `.claude/settings.json` and `.claude/settings.local.json` too, which Claude Code also loads hooks from. It reports stale Atbash entries there in `hook.projectStale` but never edits them, since project files can be committed. Files it could not read are in `hook.projectUnreadable`.

Do not edit the settings file yourself: the helper has already done it, and the hook denies a tool call that writes Claude Code settings.

When setup reaches `DONE`, when `profile connect` returns a `profileId`, and when you report a `setup check`:

- **`hook.projectStale` is not empty (`hook.verified` is then `false`):** tell the user which project settings file holds a stale Atbash entry and ask them to delete it, then restart Claude Code. Give this together with the steps below.
- **`hook.state` is `ok` or `updated`:** when `hook.removedStale` is not empty, say you removed those stale Atbash entries and that Claude Code must be restarted to stop running them. Give the remaining `hook.nextSteps`: enable the plugin if `hook.pluginEnabled` is `false`, turn hooks back on if `hook.hooksDisabled` is true, then run `/hooks` and check that the Atbash `PreToolUse` hook from the atbash plugin is listed.
- **`hook.state` is `failed`:** tell the user what failed, quote `hook.error`, and give `hook.nextSteps`. They delete any stale Atbash hook entry from the settings file it names, reinstall or enable the plugin with `/plugin` if it is missing or disabled, restart Claude Code, and check `/hooks`. `hook.statusCommand` is the installed version's status check for their own terminal.

`hook.enabled` is always `false`. Do not say the hook is active, or that Atbash is checking tool calls, until the check passed (or the user fixed the settings) and the user has confirmed the hook is listed in `/hooks` with the plugin enabled. Then make the one harmless confirming call.

## Connect an existing agent

After wallet verification and discovery, run `profile connect <job-id>` through the launcher as a background command. Unlike every other setup command, it does not print and exit: it blocks until the key is submitted. Claude Code reports the file its output is written to; read that file with `Read` to get the loopback `localUri` (on older Claude Code versions that report a shell id instead, use `BashOutput`). Setup mode allows reading only that task output file, and stopping the task with `TaskStop` — load it with `ToolSearch` first if it is not yet available — or `KillShell`. Never ask the user to open the output file, `/bashes`, or a second terminal to fetch the link themselves. Show the `localUri` to the user, then read the output again to see whether the submission succeeded. If the user abandons the connection, stop the task and cancel the job as described under **Cancel setup**. The user enters the key in that local page. The helper derives its public key and connects it only if discovery shows the verified wallet owns the matching agent. The private key is never sent to Atbash or printed. When the connection succeeds, the result carries `hook`: handle it as described under **Check the hook**.

Never ask the user to paste, upload, reveal, or dictate a private key. Never read or print credential files. Never put a key in a plan, prompt, environment assignment, command-line argument, committed file, or shell history.

## Cancel setup

`setup cancel <job-id>`, run through the same launcher, ends a setup job: it cancels the session in Connect Atbash, so its link stops working, and deletes the job's local files, including its session secret. Setup mode allows it.

- Run it when the user asks to stop, cancel, or start over, or abandons setup, while `nextAction` is `OPEN_BROWSER`, `PREPARE_PLAN`, or `REVIEW_IN_BROWSER`. Tell the user setup was cancelled. To start over, run `setup start` for a new job.
- Run it at `RECOVER` when the session was cancelled, rejected, or expired, and for an expired job you will not resume, so its secrets do not stay on disk. If the helper reports that the session had already ended on Atbash, the cleanup still succeeded.
- Do not cancel after the user approved the proposal: approved steps run in the browser and cancelling does not undo them. Let the job finish and report what was created. At `ACTIVATE` the new agent's key is waiting to be activated and the helper refuses to cancel; run `setup continue <job-id>` instead.

## Profiles and legacy compatibility

List profiles with `profile list --host claude`, select one with `profile switch --host claude --profile <id>`, or disconnect the host mapping with `profile disconnect --host claude`. Disconnecting retains the credential; it does not delete or revoke the on-chain agent.

If there is no selected profile, the hook keeps the legacy SDK configuration behavior. If `ATBASH_AGENT_KEY` or `ATBASH_ORG_NAME` conflicts with a selected profile, report the conflict and ask the user to remove or correct the override locally. Never inspect the conflicting key.

Setup runs with the hook enabled; do not ask the user to disable the plugin, which also removes this skill. Setup's own steps are not judged while there is no ready agent to judge them (a ready existing agent judges `--existing new` and that job's later steps), so a jailed or broken agent should not block them. If the hook still denies a setup step, report the exact denial and tell the user they can disconnect the current profile from their own terminal with `node "<skill-directory>/scripts/atbash-control.mjs" profile disconnect --host claude`, then start setup again. Do not describe this as bypassing an individual verdict.

To deactivate Atbash, tell the user to disable or uninstall the plugin from the `/plugin` menu (or run `claude plugin disable atbash` in their own terminal). Do not describe deactivation as bypassing an individual verdict; it disables enforcement for subsequent tool calls. Never try to run that command, edit Claude Code settings, the Atbash config file or the plugin's files, or change `ATBASH_*` variables yourself: the hook denies those tool calls deterministically, before the judge, by design. Tell the user to make the change outside the agent instead.

## Verify and troubleshoot

When the user asks whether Atbash is working, to verify it, or to troubleshoot it, first run the check through the same launcher, in exactly this form:

```text
node "<skill-directory>/scripts/atbash-control.mjs" setup check --host claude
```

It opens no session and changes nothing about the agent, profile or key; like setup, it removes stale Atbash entries from the active Claude Code settings file and reports the hook check as `hook`. Report from its result, not from files: do not read the Claude Code settings files or the Atbash configuration yourself.

- `existing`: the configured agent's public details, or `null` when nothing is configured.
- `agentStatus`: the configured agent's status (`null` when nothing is configured).
- `hook`: report it as described under **Check the hook**: the stale entries removed (`hook.removedStale`, then restart Claude Code), `hook.projectStale`, a `failed` check with `hook.error` and `hook.nextSteps`, the plugin or hooks switched off, and checking `/hooks`.
- `nextAction`:
  - `READY`: an agent is configured and ready, and the hook check passed.
  - `FIX_HOOK`: the hook check failed or could not verify the hook. Give `hook.nextSteps`.
  - `SETUP`: nothing is configured. Offer to set Atbash up with `setup start`.
  - `AGENT_NOT_READY`: the hook check passed, but the agent is not ready. Report `agentStatus.state` (for example `agent_jailed`) and offer to fix it in the Atbash dashboard or to onboard a new agent.

Even on `READY`, do not say the hook is active, or that Atbash is checking tool calls, until the user has confirmed the Atbash hook is listed in `/hooks` with the plugin enabled.

Use a harmless tool call that fits the agent's purpose, such as reading a workspace file, to verify activation. Status reports `ready`, `configuration_error`, `agent_not_registered`, `agent_jailed`, or `service_error`; it never prints the private key.

- `ALLOW` with `allow: true`: Claude Code continues the pending tool call.
- `HOLD`: Claude Code blocks this attempt pending operator review; the user explicitly retries after approval.
- `BLOCK`: Claude Code blocks the tool call.
- `ERROR`, timeout, malformed output, missing configuration, or inconsistent output: Claude Code blocks because the hook is fail closed.

Do not claim coverage for plain text responses or capabilities outside Claude Code's `PreToolUse` lifecycle hook.
