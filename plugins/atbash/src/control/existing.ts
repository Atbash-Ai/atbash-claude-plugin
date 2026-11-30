/**
 * The configuration a host already has, checked by `setup start` before it opens a new onboarding
 * session. Setup used to start straight away and run under whatever agent key was already
 * configured, so that agent's policy judged Atbash's own setup steps. The helper now stops
 * first and reports what it found - public details only, never the key - so the user chooses:
 * keep the existing agent (`--existing use`) or onboard a new one (`--existing new`, which leaves
 * the existing agent selected until the new one is activated).
 */
import { homedir } from "node:os";

import { hasAtbashConfiguration } from "../hook/bootstrap.js";
import type { AgentStatusSummary, ControlHost } from "./protocol.js";
import { ControlStore } from "./store.js";

export type ExistingChoice = "use" | "new";

export interface ExistingConfiguration {
  /** profile: an agent this helper set up or connected for the host; legacy: a key in the SDK's
   *  own configuration (config file, key file or ATBASH_AGENT_KEY). */
  source: "profile" | "legacy";
  /** The selected profile could not be read (unsafe permissions, invalid file). */
  unreadable?: true;
  profileId?: string;
  organization?: string;
  network?: "public" | "private";
  agentPubkey?: string;
  /** ATBASH_AGENT_KEY or ATBASH_ORG_NAME is set: it overrides a legacy configuration and must
   *  match a selected profile, so a new agent needs it removed. */
  environmentOverride: boolean;
}

export interface ExistingChoiceView {
  schemaVersion: 1;
  host: ControlHost;
  purpose: "onboard";
  nextAction: "CHOOSE_EXISTING";
  existing: ExistingConfiguration;
  /** The existing agent's status, checked by the helper so the user can choose knowing whether it
   *  is ready, jailed or unregistered. */
  agentStatus: AgentStatusSummary;
  choices: ExistingChoice[];
  message: string;
}

export interface UseExistingView {
  schemaVersion: 1;
  host: ControlHost;
  purpose: "onboard";
  /** DONE only when the kept agent is ready. Otherwise EXISTING_NOT_READY: setup is not finished,
   *  and the way on is a new agent (`choices`) or fixing this one in the dashboard. */
  nextAction: "DONE" | "EXISTING_NOT_READY";
  existing: ExistingConfiguration;
  agentStatus: AgentStatusSummary;
  choices?: ExistingChoice[];
  message: string;
}

export function parseExistingChoice(value: string | undefined): ExistingChoice | undefined {
  if (value === undefined) return undefined;
  if (value !== "use" && value !== "new") throw new Error("--existing must be use or new.");
  return value;
}

/** What is configured for this host now, or null when nothing is. `home` is where the SDK's own
 *  configuration (config file, key file) is looked for; a seam for tests. */
export async function existingConfiguration(
  host: ControlHost,
  store: ControlStore = new ControlStore(),
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): Promise<ExistingConfiguration | null> {
  const environmentOverride = Boolean(env.ATBASH_AGENT_KEY?.trim() || env.ATBASH_ORG_NAME?.trim());
  let selected: Awaited<ReturnType<ControlStore["selectedProfile"]>>;
  try {
    selected = await store.selectedProfile(host);
  } catch {
    return { source: "profile", unreadable: true, environmentOverride };
  }
  if (selected !== null) {
    const { profile } = selected;
    return {
      source: "profile",
      profileId: profile.profileId,
      organization: profile.organization,
      network: profile.network,
      agentPubkey: profile.agentPubkey,
      environmentOverride,
    };
  }
  return hasAtbashConfiguration({ host, env, home })
    ? { source: "legacy", environmentOverride }
    : null;
}

function describe(existing: ExistingConfiguration): string {
  if (existing.unreadable) return "an Atbash profile that could not be read";
  if (existing.source === "legacy") return "an Atbash agent key from an earlier configuration";
  const key = existing.agentPubkey ? ` (agent key ${existing.agentPubkey.slice(0, 10)}…)` : "";
  return `an Atbash agent in organization "${existing.organization ?? "unknown"}" on the ${existing.network ?? "unknown"} network${key}`;
}

export function existingChoiceView(
  host: ControlHost,
  existing: ExistingConfiguration,
  agentStatus: AgentStatusSummary,
): ExistingChoiceView {
  return {
    schemaVersion: 1,
    host,
    purpose: "onboard",
    nextAction: "CHOOSE_EXISTING",
    existing,
    agentStatus,
    choices: ["use", "new"],
    message:
      `This host already has ${describe(existing)}; its status is ${agentStatus.state}. ` +
      "Ask the user whether to keep using it (setup start --existing use) or to onboard a new agent (setup start --existing new). The agent was not changed; see hook for the hook check.",
  };
}

export function useExistingView(
  host: ControlHost,
  existing: ExistingConfiguration,
  agentStatus: AgentStatusSummary,
): UseExistingView {
  if (agentStatus.ready) {
    return {
      schemaVersion: 1,
      host,
      purpose: "onboard",
      nextAction: "DONE",
      existing,
      agentStatus,
      message: `Kept the existing agent for ${host}; it is ready.`,
    };
  }
  return {
    schemaVersion: 1,
    host,
    purpose: "onboard",
    nextAction: "EXISTING_NOT_READY",
    existing,
    agentStatus,
    choices: ["new"],
    message: `Kept the existing agent for ${host}, but it is not ready (${agentStatus.state}). Onboard a new agent with setup start --existing new, or fix this one in the dashboard.`,
  };
}
