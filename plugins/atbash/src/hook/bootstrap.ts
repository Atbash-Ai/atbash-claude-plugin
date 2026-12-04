import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { KEY_FILENAMES } from "@atbash/sdk";

import { createStatusClient, getAtbashStatus } from "../atbash/status.js";
import { existingConfiguration } from "../control/existing.js";
import type { AgentStatusSummary, ControlHost } from "../control/protocol.js";
import { ControlStore, configRoot } from "../control/store.js";
import type { PreToolUseInput } from "./protocol.js";

/**
 * Setup bootstrap for an unconfigured install.
 *
 * The guard is fail closed, so before any agent is configured it denies every
 * tool call — including the calls the setup skill needs to create the
 * configuration. While no configuration exists at all, the hook allows only
 * the exact setup steps matched here and keeps denying everything else. Any
 * existing configuration, valid or not, keeps the normal fail-closed path.
 */

export const NOT_SET_UP_REASON =
  "Atbash is not set up yet. Ask Claude to 'Set up Atbash'; until setup finishes, only the Atbash setup steps can run.";

const SETUP_SKILLS = new Set(["atbash:atbash-setup", "atbash-setup"]);
const SETUP_COMMANDS = new Set([
  "setup start",
  "setup inspect",
  "setup plan",
  "setup continue",
  "setup cancel",
  "profile connect",
  "profile list",
  "profile switch",
]);
const UNQUOTED_WORD_CHAR = /^[A-Za-z0-9_./:@=+,%-]$/;
const DOUBLE_QUOTE_ESCAPES = new Set(["$", "`", '"', "\\", "\n"]);
const PLAN_FILE = /^[A-Za-z0-9_-]{1,100}\.json$/;
const TASK_OUTPUT_FILE = /^[A-Za-z0-9_-]{1,100}\.output$/;
/**
 * Background-task tools setup mode allows by name alone. None reads a file or
 * runs a command. `TaskStop` stops a task in current Claude Code, which ships it
 * as a deferred tool — callable only after `ToolSearch` loads its schema.
 * `ToolSearch` returns schemas and nothing else, and every tool it loads is
 * still judged here when called. `BashOutput` and `KillShell` are the same two
 * operations under the names older Claude Code versions use.
 */
const SETUP_TASK_TOOLS = new Set(["TaskStop", "ToolSearch", "BashOutput", "KillShell"]);

export interface SetupBootstrap {
  hasConfiguration(): boolean;
  isSetupCall(input: PreToolUseInput): boolean;
  /** The exact plan steps self-protection lets through (see isPlanStep). */
  isPlanStep?(input: PreToolUseInput): boolean;
  /** The exact helper commands self-protection lets through (see isHelperStep). */
  isHelperStep?(input: PreToolUseInput): boolean;
  /** Atbash's own setup steps, allowed without the judge whatever is configured (see
   *  isOwnSetupStep). */
  isOwnSetupStep?(input: PreToolUseInput): boolean | Promise<boolean>;
  /** The same steps when the configured agent is known to be deactivated (see
   *  isOwnSetupStepForDeactivatedAgent). */
  isOwnSetupStepForDeactivatedAgent?(input: PreToolUseInput): boolean | Promise<boolean>;
}

/** The existing agent's status, as `setup start` checks it. */
export type ExistingAgentStatusCheck = () => Promise<AgentStatusSummary>;

export interface SetupBootstrapOptions {
  host?: ControlHost;
  env?: NodeJS.ProcessEnv;
  pluginRoot?: string | undefined;
  /** Where the SDK's own configuration (config file, key file) is looked for. Defaults to the
   *  SDK's own choice, `$HOME` or the OS home directory; a seam for tests. */
  home?: string | undefined;
  /** The existing agent's status for `setup start --existing new`; a seam for tests. */
  statusCheck?: ExistingAgentStatusCheck;
  /** How long that status check may take before the call is judged instead. */
  statusTimeoutMs?: number;
}

function hasControlCharacter(value: string): boolean {
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** The home directory the SDK reads its own configuration from, unless one is given. */
function sdkHome(options: SetupBootstrapOptions): string {
  return options.home ?? (process.env.HOME || homedir() || "");
}

/**
 * The SDK's own configuration file and key files under `home`: what its getConfigPath() and
 * keyPathCandidates() return when `$HOME` is `home`. Those take no home argument and read
 * `process.env.HOME`, so they cannot be pointed at a test fixture without changing the process
 * environment; the paths are rebuilt here instead (the key file names come from the SDK), and a
 * test compares the two in a child process whose `HOME` is a temp directory.
 */
export function sdkConfigurationPaths(home: string): { configPath: string; keyPaths: string[] } {
  const directory = join(home, ".config", "atbash");
  return {
    configPath: join(directory, "config.json"),
    keyPaths: KEY_FILENAMES.map((name) => join(directory, name)),
  };
}

function hasUserConfigKey(path: string): boolean {
  if (!existsSync(path)) return false;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { agentKey?: unknown };
    return typeof parsed.agentKey === "string" && parsed.agentKey.trim() !== "";
  } catch {
    // An unreadable config file is a configuration, just an invalid one.
    return true;
  }
}

/** True when any guard configuration source exists, valid or not. */
export function hasAtbashConfiguration(options: SetupBootstrapOptions = {}): boolean {
  const env = options.env ?? process.env;
  if (env.ATBASH_AGENT_KEY?.trim()) return true;
  if (pathExists(join(configRoot(env), "hosts", `${options.host ?? "claude"}.json`))) return true;
  // The SDK's own config file and key files, under the given home rather than the process's, so
  // a test fixture never sees a real key.
  const { configPath, keyPaths } = sdkConfigurationPaths(sdkHome(options));
  return hasUserConfigKey(configPath) || keyPaths.some(pathExists);
}

/**
 * Split a command into words the way the shell would, returning null for
 * anything beyond plain words and quoting: operators, redirection,
 * expansion, globbing, escapes, comments, and line breaks.
 */
export function splitPlainCommand(command: string): string[] | null {
  const words: string[] = [];
  let word = "";
  let inWord = false;
  let index = 0;
  while (index < command.length) {
    const char = command[index] as string;
    if (char === " " || char === "\t") {
      if (inWord) words.push(word);
      word = "";
      inWord = false;
      index += 1;
      continue;
    }
    if (char === "'") {
      const end = command.indexOf("'", index + 1);
      if (end === -1) return null;
      const quoted = command.slice(index + 1, end);
      if (hasControlCharacter(quoted)) return null;
      word += quoted;
      inWord = true;
      index = end + 1;
      continue;
    }
    if (char === '"') {
      let end = index + 1;
      while (end < command.length && command[end] !== '"') {
        const inner = command[end] as string;
        if (inner === "$" || inner === "`" || hasControlCharacter(inner)) return null;
        if (inner === "\\" && DOUBLE_QUOTE_ESCAPES.has(command[end + 1] ?? "")) return null;
        end += 1;
      }
      if (end >= command.length) return null;
      word += command.slice(index + 1, end);
      inWord = true;
      index = end + 1;
      continue;
    }
    if (!UNQUOTED_WORD_CHAR.test(char)) return null;
    word += char;
    inWord = true;
    index += 1;
  }
  if (inWord) words.push(word);
  return words;
}

function samePath(candidate: string, cwd: string, expected: string): boolean {
  const absolute = isAbsolute(candidate) ? candidate : resolve(cwd, candidate);
  return canonical(absolute) === canonical(expected);
}

function isSetupCommand(command: string, cwd: string, pluginRoot: string): boolean {
  const words = splitPlainCommand(command);
  if (!words || words[0] !== "node" || words.length < 2) return false;
  const [, script = "", ...args] = words;
  const launcher = join(pluginRoot, "skills", "atbash-setup", "scripts", "atbash-control.mjs");
  if (!samePath(script, cwd, launcher)) return false;
  const [area, action] = args;
  if (!SETUP_COMMANDS.has(`${area} ${action}`)) return false;
  // A different service origin would pair with an unknown dashboard.
  return !args.some((arg) => arg === "--service" || arg.startsWith("--service="));
}

function isPlanWrite(filePath: string, env: NodeJS.ProcessEnv): boolean {
  if (!isAbsolute(filePath)) return false;
  const plans = join(configRoot(env), "plans");
  try {
    if (lstatSync(plans).isSymbolicLink()) return false;
  } catch {
    // The helper creates the directory; a missing one cannot be a symlink.
  }
  const target = resolve(filePath);
  return dirname(target) === plans && PLAN_FILE.test(basename(target));
}

const PLAN_LAUNCHERS: Readonly<Record<string, string>> = {
  setup: "atbash-setup",
  manage: "atbash-manage",
};
const JOB_ID = /^[A-Za-z0-9_-]{1,100}$/;

/** A plan write that may skip self-protection: a write follows a symlink, so the file must not be one. */
function isPlanFile(filePath: string, env: NodeJS.ProcessEnv): boolean {
  if (!isPlanWrite(filePath, env)) return false;
  try {
    return !lstatSync(resolve(filePath)).isSymbolicLink();
  } catch {
    // A plan the helper has not seen yet is a new file, not a link.
    return true;
  }
}

/** Exactly `node <launcher> setup|manage plan <job-id> --input <plans>/<job-id>.json`, nothing else. */
function isPlanCommand(
  command: string,
  cwd: string,
  pluginRoot: string,
  env: NodeJS.ProcessEnv,
): boolean {
  const words = splitPlainCommand(command);
  if (!words || words.length !== 7 || words[0] !== "node") return false;
  const [, script = "", area = "", action, jobId = "", flag, planPath = ""] = words;
  const skill = PLAN_LAUNCHERS[area];
  if (skill === undefined || action !== "plan" || flag !== "--input") return false;
  if (!JOB_ID.test(jobId) || basename(planPath) !== `${jobId}.json`) return false;
  const launcher = join(pluginRoot, "skills", skill, "scripts", "atbash-control.mjs");
  return samePath(script, cwd, launcher) && isPlanFile(planPath, env);
}

/**
 * The two onboarding steps that touch `<config>/plans/`: writing a plan and handing it to the
 * helper. Self-protection guards the whole Atbash configuration directory, so without this the
 * guided setup and management flows could never submit a plan. A plan is a non-secret proposal
 * the user still signs in the browser; it cannot switch Atbash off or change its key. An onboarding
 * plan step is then allowed without the judge (isOwnSetupStep); a management plan step is judged.
 */
export function isPlanStep(input: PreToolUseInput, options: SetupBootstrapOptions = {}): boolean {
  const toolInput = record(input.tool_input);
  if (!toolInput) return false;
  const env = options.env ?? process.env;
  if (input.tool_name === "Write") {
    return typeof toolInput.file_path === "string" && isPlanFile(toolInput.file_path, env);
  }
  if (input.tool_name === "Bash") {
    return (
      options.pluginRoot !== undefined &&
      typeof toolInput.command === "string" &&
      isPlanCommand(toolInput.command, input.cwd, options.pluginRoot, env)
    );
  }
  return false;
}

/**
 * Helper commands, by the skill whose launcher runs them. A real install runs the launcher from
 * `~/.claude/plugins/cache/…`, a path self-protection guards, so without this every setup command
 * was denied as a change to installed Claude Code plugins. The plan commands are plan steps.
 * `profile disconnect` is not here: it switches Atbash off, which is the user's to do.
 */
const HELPER_COMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  "atbash-setup": new Set([
    "setup check",
    "setup start",
    "setup inspect",
    "setup continue",
    "setup cancel",
    "profile connect",
    "profile list",
    "profile switch",
  ]),
  "atbash-manage": new Set(["manage start", "manage inspect", "manage continue", "manage cancel"]),
};

/**
 * Exactly `node <the plugin's own launcher> <helper command> [plain arguments]`: the same strict
 * form setup mode accepts, with no `--service`. Running the plugin's own helper cannot switch
 * Atbash off or re-point it, except `profile switch`, which selects another agent; it passes only
 * while no configuration exists. Once Atbash is configured, the onboarding `setup` commands are
 * allowed without the judge (isOwnSetupStep) and the `profile` and `manage` commands are judged.
 */
export function isHelperStep(
  input: PreToolUseInput,
  options: SetupBootstrapOptions = {},
  configured: () => boolean = () => hasAtbashConfiguration(options),
): boolean {
  if (input.tool_name !== "Bash" || options.pluginRoot === undefined) return false;
  const command = record(input.tool_input)?.command;
  if (typeof command !== "string") return false;
  const words = splitPlainCommand(command);
  if (!words || words.length < 4 || words[0] !== "node") return false;
  const [, script = "", area = "", action = "", ...args] = words;
  if (args.some((arg) => arg === "--service" || arg.startsWith("--service="))) return false;
  const name = `${area} ${action}`;
  const pluginRoot = options.pluginRoot;
  const matches = Object.entries(HELPER_COMMANDS).some(
    ([skill, commands]) =>
      commands.has(name) &&
      samePath(
        script,
        input.cwd,
        join(pluginRoot, "skills", skill, "scripts", "atbash-control.mjs"),
      ),
  );
  return matches && (name !== "profile switch" || !configured());
}

/** The setup helper commands that can be exempt from the judge (see isOwnSetupStep). */
const OWN_SETUP_COMMANDS = new Set([
  "setup check",
  "setup start",
  "setup inspect",
  "setup continue",
  "setup cancel",
]);

/** How long the hook waits for the existing agent's status before judging `--existing new`. */
export const EXISTING_STATUS_TIMEOUT_MS = 5_000;

/** Status states that mean the existing agent cannot act: it is broken, so onboarding its
 *  replacement need not go through it. `service_error` is not one: the check failed.
 *  `agent_deactivated` never comes from the status check, which cannot see it: only the judge's
 *  signed reply says so (see isOwnSetupStepForDeactivatedAgent). */
const NOT_READY_STATES = new Set([
  "configuration_error",
  "agent_not_registered",
  "agent_jailed",
  "agent_deactivated",
]);

async function defaultExistingStatus(): Promise<AgentStatusSummary> {
  // Two requests at most (the agent, then its policy), each bounded so neither outlives the check.
  const status = await getAtbashStatus(() =>
    createStatusClient({ timeoutMs: Math.floor(EXISTING_STATUS_TIMEOUT_MS / 2) }),
  );
  return status.ready
    ? { ready: true, state: status.state }
    : { ready: false, state: status.state, message: status.message };
}

/** The value of a `--name value` option that appears exactly once, else undefined. */
function soleOption(args: readonly string[], name: string): string | undefined {
  if (args.some((arg) => arg.startsWith(`${name}=`))) return undefined;
  const indexes = args.flatMap((arg, index) => (arg === name ? [index] : []));
  return indexes.length === 1 ? args[(indexes[0] as number) + 1] : undefined;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    // Not unref'd: the timer keeps the hook alive until it settles, so a status check that hangs
    // without holding a handle still ends in a decision (judged) rather than an early exit.
    timer = setTimeout(() => reject(new Error("timed out")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * `setup start` with no `--existing`, or `--existing use`, changes nothing about the selected
 * agent: the first only reports what is configured, the second keeps it and repairs the hook.
 * `--existing new` opens a session to onboard a replacement, so it is exempt only when there is
 * nothing to replace, or what is there is unreadable or not ready (jailed, unregistered, invalid,
 * or deactivated, which only the judge's reply shows: isOwnSetupStepForDeactivatedAgent).
 * A ready agent's own policy judges it, and so does a status check that fails or runs out of
 * time. The check is the one the helper runs for the same command.
 */
async function isExemptStart(
  args: readonly string[],
  options: SetupBootstrapOptions,
): Promise<boolean> {
  if (args.some((arg) => arg.startsWith("--existing=") || arg.startsWith("--host="))) return false;
  if (!args.includes("--existing")) return true;
  const choice = soleOption(args, "--existing");
  if (choice === "use") return true;
  if (choice !== "new") return false;
  // The status check runs as this hook's host, so only that host's replacement can be exempt.
  if (soleOption(args, "--host") !== (options.host ?? "claude")) return false;
  return hasNoReadyAgent(options);
}

/**
 * `setup check --host <h>` reports what is configured and repairs the hook, as plain `setup start`
 * does, and changes nothing about the selected agent. Exempt only in exactly that form: one
 * `--host` with a host the helper accepts, and no other argument.
 */
function isExemptCheck(args: readonly string[]): boolean {
  return args.length === 2 && args[0] === "--host" && (args[1] === "claude" || args[1] === "codex");
}

/**
 * True while this hook's host has no ready agent to judge Atbash's own onboarding: nothing is
 * configured, the configuration is unreadable or invalid, or the existing agent is not ready
 * (jailed, unregistered, configuration_error). It is the check the helper runs for
 * `setup start --existing new`. A ready agent, a `service_error`, or a status check that fails or
 * runs out of time is false, so the call is judged.
 */
async function hasNoReadyAgent(options: SetupBootstrapOptions): Promise<boolean> {
  const host = options.host ?? "claude";
  const env = options.env ?? process.env;
  try {
    const existing = await existingConfiguration(
      host,
      new ControlStore(configRoot(env)),
      env,
      sdkHome(options),
    );
    if (existing === null || existing.unreadable === true) return true;
    const status = await withTimeout(
      (options.statusCheck ?? defaultExistingStatus)(),
      options.statusTimeoutMs ?? EXISTING_STATUS_TIMEOUT_MS,
    );
    return !status.ready && NOT_READY_STATES.has(status.state);
  } catch {
    return false;
  }
}

/**
 * True for a later step of an onboarding job that is still exempt: the job, read as the helper
 * reads it, was started by `setup start` (purpose `onboard`), is still pending (not activated,
 * not past `expiresAt`), and there is still no ready agent to judge it (hasNoReadyAgent). So a
 * job started while the agent was jailed is judged once the agent is ready again, and when a
 * ready agent's policy approved `--existing new`, that policy judges the job's later steps too.
 */
async function isPendingOnboardingJob(
  jobId: string | undefined,
  options: SetupBootstrapOptions,
): Promise<boolean> {
  if (jobId === undefined || !JOB_ID.test(jobId)) return false;
  const env = options.env ?? process.env;
  try {
    const job = await new ControlStore(configRoot(env)).readJob(jobId);
    if (job.purpose !== "onboard" || job.activatedProfileId) return false;
    if (!(Date.parse(job.expiresAt) > Date.now())) return false;
  } catch {
    return false;
  }
  return hasNoReadyAgent(options);
}

/**
 * Atbash's own onboarding steps, allowed without the judge even when an agent is already
 * configured: before, an existing agent's policy judged setup itself, so a strict or jailed agent
 * blocked the onboarding meant to replace it, and shadow mode logged every step. They are:
 *  - loading the setup skill;
 *  - `setup start` from this plugin's own launcher (plain arguments, no `--service`), within the
 *    limits of isExemptStart: a ready agent still judges `--existing new`;
 *  - `setup check --host <h>` from the same launcher, in exactly that form (isExemptCheck);
 *  - `setup inspect|continue|cancel <job>` and the plan steps (writing `<config>/plans/<job>.json`
 *    and `setup plan <job> --input` it), only for a pending onboarding job, and only while there is
 *    still no ready agent to judge them (isPendingOnboardingJob). A management job's steps change
 *    an existing agent, so they are judged; so are an expired or activated job's.
 * None of them can switch Atbash off or change its key: a session does nothing until the wallet
 * owner approves it in the browser, and activation only selects the agent that approval created.
 * `profile` commands and `manage` stay judged.
 */
export async function isOwnSetupStep(
  input: PreToolUseInput,
  options: SetupBootstrapOptions = {},
): Promise<boolean> {
  const toolInput = record(input.tool_input);
  if (!toolInput) return false;
  const env = options.env ?? process.env;
  if (input.tool_name === "Skill") {
    return typeof toolInput.skill === "string" && SETUP_SKILLS.has(toolInput.skill);
  }
  if (input.tool_name === "Write") {
    const filePath = toolInput.file_path;
    return (
      typeof filePath === "string" &&
      isPlanFile(filePath, env) &&
      (await isPendingOnboardingJob(basename(filePath).slice(0, -".json".length), options))
    );
  }
  if (input.tool_name !== "Bash" || options.pluginRoot === undefined) return false;
  const command = toolInput.command;
  if (typeof command !== "string") return false;
  const words = splitPlainCommand(command);
  if (!words || words[0] !== "node") return false;
  const [, script = "", area = "", action = "", ...args] = words;
  if (area === "setup" && action === "plan") {
    return (
      isPlanCommand(command, input.cwd, options.pluginRoot, env) &&
      (await isPendingOnboardingJob(args[0], options))
    );
  }
  if (!OWN_SETUP_COMMANDS.has(`${area} ${action}`)) return false;
  if (args.some((arg) => arg === "--service" || arg.startsWith("--service="))) return false;
  const launcher = join(
    options.pluginRoot,
    "skills",
    "atbash-setup",
    "scripts",
    "atbash-control.mjs",
  );
  if (!samePath(script, input.cwd, launcher)) return false;
  if (action === "check") return isExemptCheck(args);
  return action === "start"
    ? isExemptStart(args, options)
    : isPendingOnboardingJob(args[0], options);
}

/**
 * Atbash's own setup steps (isOwnSetupStep) for a configured agent that is deactivated.
 *
 * The status check cannot tell a deactivated agent from a ready one, so `setup start --existing
 * new` and an onboarding job's later steps go to the judge. The judge does not judge a deactivated
 * agent: it answers, signed, that the agent is deactivated, and every call is refused, the setup
 * meant to replace the agent included. The runner asks this only for a refusal whose
 * signed reply said so (GuardDecision.agentDeactivated), and allows the call when it is one of
 * these steps: the same steps, in the same exact forms, that are exempt while the agent is jailed.
 * A deactivated agent can approve nothing, so skipping it lets no working policy be bypassed, and
 * the new agent still exists only once the wallet owner approves it in the browser.
 */
export function isOwnSetupStepForDeactivatedAgent(
  input: PreToolUseInput,
  options: SetupBootstrapOptions = {},
): Promise<boolean> {
  return isOwnSetupStep(input, {
    ...options,
    statusCheck: async () => ({
      ready: false,
      state: "agent_deactivated",
      message: "The configured Atbash agent is deactivated.",
    }),
  });
}

/**
 * Claude Code writes a background task's output to
 * `<tmp>/claude/<project>/<session-id>/tasks/<task-id>.output`, named after the
 * session the hook is told about. Requiring that shape, for this session only,
 * is what keeps a setup-mode Read away from everything else on disk — including
 * the credential files setup mode exists to protect.
 */
function isTaskOutputShape(path: string, sessionId: string): boolean {
  const tasks = dirname(path);
  return (
    TASK_OUTPUT_FILE.test(basename(path)) &&
    basename(tasks) === "tasks" &&
    basename(dirname(tasks)) === sessionId
  );
}

function isTaskOutputRead(filePath: string, sessionId: string): boolean {
  if (!isAbsolute(filePath) || sessionId.trim() === "") return false;
  const target = resolve(filePath);
  if (!isTaskOutputShape(target, sessionId)) return false;
  // Judge where the read actually lands, not the name it was asked for: a
  // symlink at this path, or a symlinked directory above it, could otherwise
  // point anywhere. A file that does not exist yet resolves to itself.
  return isTaskOutputShape(canonical(target), sessionId);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function isSetupToolCall(
  input: PreToolUseInput,
  options: SetupBootstrapOptions = {},
): boolean {
  // `profile connect` prints the key-import URL and then blocks waiting for the
  // submission, so it runs in the background and the URL lands in that task's
  // output. Without these the assistant cannot read the URL it just caused to
  // be printed, nor stop the task it started, and setup stalls on the user
  // fetching it themselves. Every other call stays denied while setup mode is
  // active, so the tasks these can reach are the ones setup mode permitted.
  if (SETUP_TASK_TOOLS.has(input.tool_name)) return true;

  const toolInput = record(input.tool_input);
  if (!toolInput) return false;

  if (input.tool_name === "Read") {
    return (
      typeof toolInput.file_path === "string" &&
      isTaskOutputRead(toolInput.file_path, input.session_id)
    );
  }

  if (input.tool_name === "Skill") {
    return typeof toolInput.skill === "string" && SETUP_SKILLS.has(toolInput.skill);
  }
  if (input.tool_name === "Bash") {
    return (
      options.pluginRoot !== undefined &&
      typeof toolInput.command === "string" &&
      isSetupCommand(toolInput.command, input.cwd, options.pluginRoot)
    );
  }
  if (input.tool_name === "Write") {
    return (
      typeof toolInput.file_path === "string" &&
      isPlanWrite(toolInput.file_path, options.env ?? process.env)
    );
  }
  return false;
}

/** The plugin root is two levels above the running hook script (runtime/pre-tool-use.cjs). */
export function pluginRootFromEntry(entry = process.argv[1]): string | undefined {
  if (!entry) return undefined;
  try {
    return dirname(dirname(realpathSync(entry)));
  } catch {
    return undefined;
  }
}

export function createSetupBootstrap(options: SetupBootstrapOptions = {}): SetupBootstrap {
  const resolved = { ...options, pluginRoot: options.pluginRoot ?? pluginRootFromEntry() };
  return {
    hasConfiguration: () => hasAtbashConfiguration(resolved),
    isSetupCall: (input) => isSetupToolCall(input, resolved),
    isPlanStep: (input) => isPlanStep(input, resolved),
    isHelperStep: (input) => isHelperStep(input, resolved),
    isOwnSetupStep: (input) => isOwnSetupStep(input, resolved),
    isOwnSetupStepForDeactivatedAgent: (input) =>
      isOwnSetupStepForDeactivatedAgent(input, resolved),
  };
}
