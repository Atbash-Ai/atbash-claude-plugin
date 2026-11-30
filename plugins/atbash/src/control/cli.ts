import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";

import { checkClaudeHook, type ClaudeHookReport } from "./hook-check.js";
import {
  existingChoiceView,
  existingConfiguration,
  parseExistingChoice,
  useExistingView,
  type ExistingConfiguration,
} from "./existing.js";
import {
  activeAgentStatus,
  defaultStatusCheck,
  type AgentStatusCheck,
  cancelControlJob,
  continueControlJob,
  inspectControlJob,
  startControlJob,
  submitControlPlan,
} from "./workflow.js";
import type {
  AgentStatusSummary,
  ControlHost,
  ControlPurpose,
  SetupCheckNextAction,
  SetupCheckView,
} from "./protocol.js";
import { startLocalImportServer } from "./local-import.js";
import { ControlStore } from "./store.js";

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function required(value: string | undefined, message: string): string {
  if (!value) throw new Error(message);
  return value;
}

function host(value: string | undefined): ControlHost {
  if (value !== "codex" && value !== "claude") throw new Error("--host must be codex or claude.");
  return value;
}

/** The hook check for this installed version: the runtime directory is the one holding this
 *  helper (runtime/control.cjs). */
export function checkInstalledClaudeHook(): ClaudeHookReport {
  const script = process.argv[1] ?? "";
  let runtimeDir = dirname(script);
  try {
    runtimeDir = dirname(realpathSync(script));
  } catch {
    // checkClaudeHook reports the missing runtime itself
  }
  // Claude Code runs the helper in the project; CLAUDE_PROJECT_DIR names it when the host sets it.
  const projectDir = process.env.CLAUDE_PROJECT_DIR?.trim() || process.cwd();
  return checkClaudeHook({ runtimeDir, projectDir, env: process.env, home: homedir() });
}

export interface ControlOptions {
  /** Checks the Claude Code hook on setup, `setup check` and activation; a seam for tests. */
  checkHook?: () => ClaudeHookReport;
  /** The existing agent's status for `setup start`; a seam for tests. */
  statusCheck?: AgentStatusCheck;
  /** Where profiles live; a seam for tests. */
  store?: ControlStore;
  env?: NodeJS.ProcessEnv;
  /** Where the SDK's own configuration (config file, key file) is looked for; a seam for tests. */
  home?: string;
}

/** On setup, on `setup check` and on activation for Claude Code, the helper removes stale Atbash entries from the
 *  active settings file, verifies the installed plugin's hook, and reports it as `hook`. */
export function withHook<T extends object>(
  result: T,
  forHost: string,
  options: ControlOptions,
): T | (T & { hook: ClaudeHookReport }) {
  if (forHost !== "claude") return result;
  return { ...result, hook: (options.checkHook ?? checkInstalledClaudeHook)() };
}

function setupCheckNextAction(
  existing: ExistingConfiguration | null,
  agentStatus: AgentStatusSummary | null,
  hook: ClaudeHookReport | undefined,
): SetupCheckNextAction {
  // No hook report: this helper does not install the hook for that host, so only the agent counts.
  if (hook !== undefined && (hook.state === "failed" || !hook.verified)) return "FIX_HOOK";
  if (existing === null) return "SETUP";
  return agentStatus?.ready === true ? "READY" : "AGENT_NOT_READY";
}

const SETUP_CHECK_MESSAGES: Readonly<Record<SetupCheckNextAction, string>> = {
  READY:
    "An agent is configured and ready, and the hook check passed. Only the user can confirm in /hooks that Claude Code runs the hook.",
  FIX_HOOK: "The hook check failed or could not verify the hook; follow hook.nextSteps.",
  SETUP: "No Atbash agent is configured for this host; run setup start to set one up.",
  AGENT_NOT_READY:
    "An agent is configured, but it is not ready; see agentStatus. Fix it in the Atbash dashboard or onboard a new agent with setup start.",
};

/**
 * `setup check --host <h>`: what is configured for the host, the agent's status, and the hook
 * check, which removes stale Atbash hook entries as on setup. It opens no session and creates or
 * changes no job, profile, credential or key, so it is safe to run whenever the user asks whether
 * Atbash is working. Any argument other than `--host <h>` is refused.
 */
async function setupCheck(args: string[], options: ControlOptions): Promise<SetupCheckView> {
  if (args.length !== 4 || args[2] !== "--host") {
    throw new Error("Usage: setup check --host codex|claude (no other arguments).");
  }
  const forHost = host(args[3]);
  const existing = await existingConfiguration(forHost, options.store, options.env, options.home);
  const agentStatus =
    existing === null ? null : await activeAgentStatus(options.statusCheck ?? defaultStatusCheck);
  const checked: { hook?: ClaudeHookReport } = withHook({}, forHost, options);
  const nextAction = setupCheckNextAction(existing, agentStatus, checked.hook);
  return {
    schemaVersion: 1,
    host: forHost,
    nextAction,
    existing,
    agentStatus,
    ...checked,
    message: SETUP_CHECK_MESSAGES[nextAction],
  };
}

const AREA_PURPOSE: Readonly<Record<"setup" | "manage", ControlPurpose>> = {
  setup: "onboard",
  manage: "manage",
};

/**
 * The job, after checking it belongs to the area the command names: `setup` runs onboarding jobs
 * and `manage` runs management jobs. The hook lets onboarding steps through without the judge, so a
 * management job must not be reachable through a `setup` command.
 */
async function jobForArea(
  area: "setup" | "manage",
  command: string,
  jobId: string,
  store: ControlStore,
): Promise<void> {
  const job = await store.readJob(jobId);
  if (job.purpose === AREA_PURPOSE[area]) return;
  const owner = area === "setup" ? "manage" : "setup";
  throw new Error(
    `Job ${jobId} is a${job.purpose === "onboard" ? "n onboarding" : " management"} job; run "${owner} ${command} ${jobId}" instead.`,
  );
}

export async function runControl(
  args = process.argv.slice(2),
  options: ControlOptions = {},
): Promise<unknown> {
  const [area, command, positional] = args;
  if (area === "setup" && command === "check") return setupCheck(args, options);
  if (area === "setup" && command === "start") {
    // An agent already configured for this host: stop and let the user choose before anything is
    // created or changed. `--existing new` onboards a new agent; the existing one stays selected
    // until the new one is activated.
    const forHost = host(option(args, "--host"));
    const choice = parseExistingChoice(option(args, "--existing"));
    const existing = await existingConfiguration(forHost, options.store, options.env, options.home);
    const status = () => activeAgentStatus(options.statusCheck ?? defaultStatusCheck);
    if (existing === null && choice === "use")
      throw new Error(
        "No Atbash agent is configured for this host; run setup start without --existing.",
      );
    // Nothing about the agent changes, but the hook is checked and repaired as on any setup.
    if (existing !== null && choice === undefined)
      return withHook(existingChoiceView(forHost, existing, await status()), forHost, options);
    if (existing !== null && choice === "use")
      return withHook(useExistingView(forHost, existing, await status()), forHost, options);
  }
  if ((area === "setup" || area === "manage") && command === "start") {
    const deviceName = option(args, "--device");
    const serviceOrigin = option(args, "--service");
    const job = await startControlJob({
      host: host(option(args, "--host")),
      purpose: area === "setup" ? "onboard" : "manage",
      ...(deviceName ? { deviceName } : {}),
      ...(serviceOrigin ? { serviceOrigin } : {}),
      ...(options.store ? { store: options.store } : {}),
    });
    return area === "setup" ? withHook(job, job.host, options) : job;
  }
  if (
    (area === "setup" || area === "manage") &&
    (command === "inspect" || command === "plan" || command === "continue" || command === "cancel")
  ) {
    const jobId = required(positional, "A job ID is required.");
    const store = options.store ?? new ControlStore();
    await jobForArea(area, command, jobId, store);
    if (command === "inspect") return inspectControlJob(jobId, store);
    if (command === "plan") {
      return submitControlPlan(
        jobId,
        required(option(args, "--input"), "--input must point to a non-secret plan JSON file."),
        store,
      );
    }
    if (command === "cancel") return cancelControlJob(jobId, store);
    const view = await continueControlJob(jobId, store, options.statusCheck ?? defaultStatusCheck);
    // Activation: setup has just made (or already made) a profile active.
    return area === "setup" && view.nextAction === "DONE"
      ? withHook(view, view.host, options)
      : view;
  }
  if (area === "profile" && command === "connect") {
    const local = await startLocalImportServer({
      jobId: required(positional, "A job ID is required."),
    });
    process.stdout.write(
      `${JSON.stringify({ localUri: local.localUri, expiresInSeconds: 600 })}\n`,
    );
    const connected = await local.completion;
    return withHook(connected, connected.host, options);
  }
  if (area === "profile" && command === "list") {
    const requestedHost = option(args, "--host");
    return {
      profiles: await new ControlStore().listProfiles(
        requestedHost ? host(requestedHost) : undefined,
      ),
    };
  }
  if (area === "profile" && command === "switch") {
    const requestedHost = host(option(args, "--host"));
    const profileId = required(option(args, "--profile"), "--profile is required.");
    await new ControlStore().selectProfile(requestedHost, profileId);
    return { ok: true, host: requestedHost, profileId };
  }
  if (area === "profile" && command === "disconnect") {
    const requestedHost = host(option(args, "--host"));
    await new ControlStore().disconnectHost(requestedHost);
    return { ok: true, host: requestedHost, disconnected: true };
  }
  throw new Error(
    "Usage: control setup check --host <host>; setup|manage start|inspect|plan|continue|cancel; profile connect|list|switch|disconnect",
  );
}
