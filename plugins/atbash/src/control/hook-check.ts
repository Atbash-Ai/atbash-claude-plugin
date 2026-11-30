/**
 * Hook check, run by the setup helper on setup and on activation for Claude Code.
 *
 * Claude Code runs the hook from the installed plugin itself (hooks/hooks.json, with
 * `${CLAUDE_PLUGIN_ROOT}` resolved to the installed version), so there is nothing to register.
 * What can go wrong is a hook in the user's Claude Code settings that names an Atbash runtime by
 * its absolute path: after an update it runs an older version, or a file that no longer exists,
 * and a hook that cannot start is no gate. This check removes those stale Atbash entries from the
 * active settings file (every other hook and setting is kept), verifies that the installed
 * plugin's own hook points to an existing runtime file, and reports whether the plugin and hooks
 * are switched on in that file. Whether Claude Code is running the hook is only certain once the
 * user has checked /hooks, so the report never says the hook is active.
 */
import {
  chmodSync,
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

export const HOOK_SCRIPT = "pre-tool-use.cjs";
const PLUGIN_ROOT_VARIABLE = "${CLAUDE_PLUGIN_ROOT}";
// Where Claude Code installs a marketplace plugin: <config>/plugins/cache/<marketplace>/<plugin>/
// <version>/. A script at the `atbash` plugin's place there is this plugin's runtime of some
// version, whoever's marketplace it came from.
const CACHE_RUNTIME =
  /[\\/]plugins[\\/]cache[\\/]([^\\/]+)[\\/]atbash[\\/][^\\/]+[\\/]runtime[\\/]pre-tool-use\.cjs$/;
// The script a command runs: a quoted or bare path ending in pre-tool-use.cjs.
const SCRIPT_IN_COMMAND =
  /"([^"]*[\\/]pre-tool-use\.cjs)"|(?:^|\s)([^\s"]*[\\/]pre-tool-use\.cjs)(?=\s|$)/;

type JsonObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A refusal: the settings file cannot be handled safely, and nothing has been written. */
export class HookCheckRefusal extends Error {}

export interface ClaudeHookReport {
  /** ok: nothing to remove; updated: stale Atbash entries were removed; failed: see `error`. */
  state: "ok" | "updated" | "failed";
  /** The Claude Code settings file checked. */
  settingsPath: string;
  /** The installed version's hook script. */
  runtime: string;
  /** The script paths of the stale Atbash entries removed, in file order. */
  removedStale: string[];
  /** True when the installed plugin's own hook runs the existing `runtime` and no stale Atbash
   *  entry is left in the user settings file or in the project's settings files. */
  verified: boolean;
  /** Stale Atbash entries found in the project's `.claude/settings.json` or
   *  `.claude/settings.local.json`. Reported, never removed: project files can be committed to a
   *  repository, so the user deletes the entry. */
  projectStale: { settingsPath: string; script: string }[];
  /** Project settings files that exist but could not be read as JSON, so were not checked. */
  projectUnreadable: string[];
  /** `enabledPlugins` for this plugin in the settings file: true, false, or "unknown" when the
   *  file does not say (a local install, or a setting elsewhere). */
  pluginEnabled: boolean | "unknown";
  /** True when the settings file switches every hook off (`disableAllHooks`). */
  hooksDisabled: boolean;
  /** Always false: only the user can confirm in /hooks that Claude Code runs the hook. */
  enabled: false;
  error?: string;
  /** The installed version's status check, for the user's own terminal. */
  statusCommand: string;
  /** What the user has to do next, in order. */
  nextSteps: string[];
}

export interface HookCheckContext {
  /** The installed plugin's runtime directory: the one holding this helper. */
  runtimeDir: string;
  /** The project Claude Code runs in, whose .claude/settings.json and settings.local.json are
   *  checked too (report only). Unset: no project files are checked. */
  projectDir?: string;
  env: Readonly<Record<string, string | undefined>>;
  home: string;
  /** Test seam: runs between the temp-file write and the compare-and-swap. */
  beforeSwap?: () => void;
}

/** The active user settings file: $CLAUDE_CONFIG_DIR/settings.json, else ~/.claude/settings.json. */
export function claudeSettingsPath(context: Pick<HookCheckContext, "env" | "home">): string {
  const configDir = context.env.CLAUDE_CONFIG_DIR?.trim();
  return join(configDir ? resolve(configDir) : join(context.home, ".claude"), "settings.json");
}

/** The script a hook command runs, or undefined. */
export function commandScript(command: unknown): string | undefined {
  if (typeof command !== "string") return undefined;
  const match = SCRIPT_IN_COMMAND.exec(command);
  return match?.[1] ?? match?.[2];
}

function readsAsAtbashManifest(path: string): boolean {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isPlainObject(parsed) && parsed.name === "atbash";
  } catch {
    return false;
  }
}

/** Whether an absolute script path is provably some version of this plugin's runtime hook: the
 *  `atbash` plugin's place in a Claude Code plugin cache, or next to a plugin manifest named
 *  `atbash`. A script merely called pre-tool-use.cjs is not enough. */
export function isAtbashRuntimePath(path: string): boolean {
  if (!isAbsolute(path) || !/[\\/]runtime[\\/]pre-tool-use\.cjs$/.test(path)) return false;
  if (CACHE_RUNTIME.test(path)) return true;
  return readsAsAtbashManifest(join(dirname(dirname(path)), ".claude-plugin", "plugin.json"));
}

function samePath(a: string, b: string): boolean {
  const real = (path: string) => {
    try {
      return realpathSync(path);
    } catch {
      return resolve(path);
    }
  };
  return real(a) === real(b);
}

/** A settings hook that runs an Atbash runtime other than the installed one: an older or newer
 *  version, or one that no longer exists. */
export function isStaleAtbashHook(hook: unknown, currentScript: string): boolean {
  if (!isPlainObject(hook)) return false;
  const script = commandScript(hook.command);
  return script !== undefined && isAtbashRuntimePath(script) && !samePath(script, currentScript);
}

function preToolUseGroups(settings: JsonObject): JsonObject[] {
  const hooks = settings.hooks;
  if (!isPlainObject(hooks) || !Array.isArray(hooks.PreToolUse)) return [];
  return hooks.PreToolUse.filter(isPlainObject);
}

/** The stale Atbash hooks a settings document holds, in file order. */
export function staleAtbashHooks(settings: JsonObject, currentScript: string): unknown[] {
  return preToolUseGroups(settings).flatMap((group) =>
    Array.isArray(group.hooks)
      ? group.hooks.filter((hook) => isStaleAtbashHook(hook, currentScript))
      : [],
  );
}

/** The settings without the stale Atbash hooks: a group left empty is dropped, an emptied
 *  PreToolUse key is dropped, and everything else is returned as it was. */
export function removeStaleAtbashHooks(settings: JsonObject, currentScript: string): JsonObject {
  const hooks = settings.hooks;
  if (!isPlainObject(hooks) || !Array.isArray(hooks.PreToolUse)) return settings;
  const groups = hooks.PreToolUse.flatMap((group: unknown) => {
    if (!isPlainObject(group) || !Array.isArray(group.hooks)) return [group];
    if (!group.hooks.some((hook) => isStaleAtbashHook(hook, currentScript))) return [group];
    const remaining = group.hooks.filter((hook) => !isStaleAtbashHook(hook, currentScript));
    return remaining.length === 0 ? [] : [{ ...group, hooks: remaining }];
  });
  const nextHooks: JsonObject = { ...hooks };
  if (groups.length === 0) delete nextHooks.PreToolUse;
  else nextHooks.PreToolUse = groups;
  return { ...settings, hooks: nextHooks };
}

/** The installed plugin's own hook must run the existing runtime next to this helper: its
 *  hooks/hooks.json has a catch-all PreToolUse command on `${CLAUDE_PLUGIN_ROOT}/runtime/
 *  pre-tool-use.cjs`, and that file exists. Returns the runtime's real path. */
export function verifyPluginHook(runtimeDir: string): string {
  const pluginRoot = dirname(resolve(runtimeDir));
  if (!readsAsAtbashManifest(join(pluginRoot, ".claude-plugin", "plugin.json"))) {
    throw new HookCheckRefusal(
      `${pluginRoot} is not the Atbash plugin (no .claude-plugin/plugin.json named atbash).`,
    );
  }
  const runtime = join(pluginRoot, "runtime", HOOK_SCRIPT);
  if (!existsSync(runtime)) {
    throw new HookCheckRefusal(`The installed plugin's runtime ${runtime} does not exist.`);
  }
  let declared: unknown;
  try {
    declared = JSON.parse(readFileSync(join(pluginRoot, "hooks", "hooks.json"), "utf8"));
  } catch {
    throw new HookCheckRefusal(
      `${join(pluginRoot, "hooks", "hooks.json")} is missing or not valid JSON.`,
    );
  }
  const groups =
    isPlainObject(declared) &&
    isPlainObject(declared.hooks) &&
    Array.isArray(declared.hooks.PreToolUse)
      ? declared.hooks.PreToolUse.filter(isPlainObject)
      : [];
  const points = groups.some(
    (group) =>
      group.matcher === "*" &&
      Array.isArray(group.hooks) &&
      group.hooks.some((hook) => {
        const script = isPlainObject(hook) ? commandScript(hook.command) : undefined;
        if (script === undefined || !script.startsWith(PLUGIN_ROOT_VARIABLE)) return false;
        const resolved = join(pluginRoot, script.slice(PLUGIN_ROOT_VARIABLE.length));
        return existsSync(resolved) && samePath(resolved, runtime);
      }),
  );
  if (!points) {
    throw new HookCheckRefusal(
      `The installed plugin's hooks/hooks.json has no catch-all PreToolUse hook running ${runtime}.`,
    );
  }
  return realpathSync(runtime);
}

/** The settings file as written: the real file behind a symlink, never the link itself. */
function writeTarget(path: string): string {
  try {
    lstatSync(path);
  } catch {
    return path;
  }
  try {
    return realpathSync(path);
  } catch {
    throw new HookCheckRefusal(
      `${path} is a link to a file that does not exist; fix the link first.`,
    );
  }
}

/** Temp file in the same directory with the file's own mode, then rename, only if the file still
 *  holds the bytes that were read. */
function writeAtomically(
  target: string,
  text: string,
  expected: string,
  beforeSwap?: () => void,
): void {
  const mode = statSync(target).mode & 0o777;
  const temporary = join(
    dirname(target),
    `.${basename(target)}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`,
  );
  try {
    writeFileSync(temporary, text, { encoding: "utf8", flag: "wx", mode });
    if (process.platform !== "win32") chmodSync(temporary, mode);
    beforeSwap?.();
    if (readFileSync(target, "utf8") !== expected) {
      throw new HookCheckRefusal(
        `${target} changed while the helper was running; nothing was written.`,
      );
    }
    renameSync(temporary, target);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

function pluginKey(runtime: string): string | undefined {
  const marketplace = CACHE_RUNTIME.exec(runtime)?.[1];
  return marketplace === undefined ? undefined : `atbash@${marketplace}`;
}

function sameFile(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return resolve(a) === resolve(b);
  }
}

/** Stale Atbash entries in the project's settings files, which Claude Code also loads hooks from.
 *  Read only: a project file is never written. A file that is the user settings file (a project
 *  at the home directory) is skipped, since it was checked already. */
export function projectStaleHooks(
  projectDir: string | undefined,
  userSettings: string,
  currentScript: string,
): { stale: { settingsPath: string; script: string }[]; unreadable: string[] } {
  const stale: { settingsPath: string; script: string }[] = [];
  const unreadable: string[] = [];
  if (projectDir === undefined) return { stale, unreadable };
  for (const name of ["settings.json", "settings.local.json"]) {
    const path = join(resolve(projectDir), ".claude", name);
    if (!existsSync(path) || sameFile(path, userSettings)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      unreadable.push(path);
      continue;
    }
    if (!isPlainObject(parsed)) {
      unreadable.push(path);
      continue;
    }
    for (const hook of staleAtbashHooks(parsed, currentScript)) {
      stale.push({ settingsPath: path, script: commandScript((hook as JsonObject).command) ?? "" });
    }
  }
  return { stale, unreadable };
}

const HOOKS_STEP =
  "In Claude Code, run /hooks and check that the Atbash PreToolUse hook from the atbash plugin is listed.";
const CONFIRM_STEP =
  "Confirm once it is listed. Until then, do not assume Atbash is checking tool calls.";

/** Remove stale Atbash entries from the active Claude Code settings file and verify the installed
 *  plugin's own hook. Never throws: a failure is a report with the manual steps. */
export function checkClaudeHook(context: HookCheckContext): ClaudeHookReport {
  const settingsPath = claudeSettingsPath(context);
  const runtimePath = join(context.runtimeDir, HOOK_SCRIPT);
  const statusCommand = `node "${join(context.runtimeDir, "status.cjs")}"`;
  try {
    const runtime = verifyPluginHook(context.runtimeDir);
    const target = writeTarget(settingsPath);
    const text = existsSync(target) ? readFileSync(target, "utf8") : undefined;
    let settings: JsonObject = {};
    if (text !== undefined) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new HookCheckRefusal(`${settingsPath} is not valid JSON; nothing was changed.`);
      }
      if (!isPlainObject(parsed)) {
        throw new HookCheckRefusal(`${settingsPath} must hold a JSON object; nothing was changed.`);
      }
      settings = parsed;
    }
    const stale = staleAtbashHooks(settings, runtime);
    const removedStale = stale.map((hook) => commandScript((hook as JsonObject).command) ?? "");
    if (stale.length > 0 && text !== undefined) {
      const next = removeStaleAtbashHooks(settings, runtime);
      writeAtomically(target, `${JSON.stringify(next, null, 2)}\n`, text, context.beforeSwap);
      const reread: unknown = JSON.parse(readFileSync(target, "utf8"));
      if (!isPlainObject(reread) || staleAtbashHooks(reread, runtime).length > 0) {
        throw new HookCheckRefusal(
          `${settingsPath} still holds a stale Atbash entry after the update.`,
        );
      }
      settings = reread;
    }
    const key = pluginKey(runtime);
    const enabledPlugins = settings.enabledPlugins;
    const flag =
      key !== undefined && isPlainObject(enabledPlugins) ? enabledPlugins[key] : undefined;
    const pluginEnabled: boolean | "unknown" = typeof flag === "boolean" ? flag : "unknown";
    const hooksDisabled = settings.disableAllHooks === true;
    const project = projectStaleHooks(context.projectDir, settingsPath, runtime);
    const nextSteps = [
      ...project.stale.map(
        (entry) =>
          `Delete the stale Atbash hook entry from ${entry.settingsPath}: its command runs ${entry.script}, not the installed ${runtime}. The helper does not edit project settings.`,
      ),
      ...project.unreadable.map(
        (path) =>
          `${path} is not valid JSON, so it was not checked; if it has an Atbash hook entry for another version, delete it.`,
      ),
      ...(removedStale.length > 0 || project.stale.length > 0
        ? [
            "Restart Claude Code: it reads hooks when a session starts, so stale entries run until then.",
          ]
        : []),
      ...(pluginEnabled === false
        ? [
            `Enable the plugin: /plugin, then enable atbash (or run claude plugin enable ${key ?? "atbash"} in your own terminal), and restart Claude Code.`,
          ]
        : []),
      ...(hooksDisabled
        ? [
            `${settingsPath} turns every hook off (disableAllHooks). Atbash cannot check tool calls until you remove that setting and restart Claude Code.`,
          ]
        : []),
      HOOKS_STEP,
      CONFIRM_STEP,
    ];
    return {
      state: removedStale.length > 0 ? "updated" : "ok",
      settingsPath,
      runtime,
      removedStale,
      verified: project.stale.length === 0,
      projectStale: project.stale,
      projectUnreadable: project.unreadable,
      pluginEnabled,
      hooksDisabled,
      enabled: false,
      statusCommand,
      nextSteps,
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      state: "failed",
      settingsPath,
      runtime: runtimePath,
      removedStale: [],
      verified: false,
      projectStale: [],
      projectUnreadable: [],
      pluginEnabled: "unknown",
      hooksDisabled: false,
      enabled: false,
      error: detail,
      statusCommand,
      nextSteps: [
        `Open ${settingsPath} and delete any PreToolUse hook entry whose command runs an Atbash runtime other than ${runtimePath} (for example an older version under plugins/cache/.../atbash/<version>/runtime/pre-tool-use.cjs).`,
        "If the Atbash plugin is missing or disabled, reinstall or enable it with /plugin.",
        "Restart Claude Code.",
        HOOKS_STEP,
        `Optionally check the agent and the hook from your own terminal: ${statusCommand}`,
        CONFIRM_STEP,
      ],
    };
  }
}
