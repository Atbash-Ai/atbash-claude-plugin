import type { ToolCallInput } from "@atbash/sdk";

import {
  createAtbashGuard,
  describeUnenforcedPermit,
  GuardConfigError,
  type GuardDecision,
  type ToolCallGuard,
  type UnenforcedPermit,
} from "../atbash/guard.js";
import { createSetupBootstrap, NOT_SET_UP_REASON, type SetupBootstrap } from "./bootstrap.js";
import { buildAtbashContext } from "./context.js";
import { sanitizeReason, type PreToolUseInput } from "./protocol.js";
import {
  atbashStateReason,
  checkAtbashStateAccess,
  checkSelfProtection,
  defaultSelfProtectionContext,
  selfProtectionReason,
  type SelfProtectionContext,
  type SelfProtectionHit,
} from "./self-protection.js";

export type GuardFactory = () => ToolCallGuard;

export type HookOutcome =
  | {
      allow: true;
      source: "atbash" | "setup-bootstrap";
      /**
       * Present when the organisation's enforcement mode (shadow, monitor or off), not the judge's
       * verdict, permitted the call: what would have happened under enforcement, for the local log.
       */
      unenforced?: UnenforcedPermit;
    }
  | { allow: false; reason: string; verdict: "HOLD" | "BLOCK" | "ERROR" };

function formatReference(toolCallId: string | undefined): string {
  if (toolCallId === undefined || toolCallId.trim() === "") {
    return "";
  }
  return ` Reference: ${toolCallId.trim().slice(0, 200)}.`;
}

function denyFromDecision(decision: GuardDecision): HookOutcome {
  const verdict =
    decision.verdict === "HOLD" || decision.verdict === "BLOCK" ? decision.verdict : "ERROR";
  const fallback =
    verdict === "HOLD"
      ? "Atbash held this action for operator review."
      : verdict === "BLOCK"
        ? "Atbash blocked this action."
        : "Atbash could not produce a safe decision.";
  const reason = sanitizeReason(decision.reason ?? "", fallback);

  return {
    allow: false,
    verdict,
    reason: `Atbash ${verdict}: ${reason}${formatReference(decision.toolCallId)}`,
  };
}

export async function evaluatePreToolUse(
  input: PreToolUseInput,
  createGuard: GuardFactory = createAtbashGuard,
  bootstrap: SetupBootstrap = createSetupBootstrap(),
  protection: SelfProtectionContext = defaultSelfProtectionContext(input.cwd),
): Promise<HookOutcome> {
  // Local and deterministic, before the judge or even the configuration: a call that would switch
  // Atbash off or re-point it is denied whatever the judge would say, and whether or not Atbash is
  // configured. A failure of the check itself is a deny, never a pass to the judge.
  // The exceptions are an exact plan step (bootstrap.isPlanStep): a non-secret plan under
  // <config>/plans/ that the user still signs in the browser, and an exact helper command
  // (bootstrap.isHelperStep), which a real install runs from the guarded plugin cache. Both still
  // go on to isOwnSetupStep or the judge below.
  // Any call that names the Atbash configuration directory, reads included, is denied here too
  // (checkAtbashStateAccess), so it never reaches the judge. Only the plan steps name it on purpose;
  // a helper command never needs to, so it is checked like any other call.
  let hit: SelfProtectionHit | undefined;
  let stateHit: SelfProtectionHit | undefined;
  try {
    const planStep = bootstrap.isPlanStep?.(input) === true;
    if (!planStep && bootstrap.isHelperStep?.(input) !== true) {
      hit = checkSelfProtection(input.tool_name, input.tool_input, protection);
    }
    if (!planStep && hit === undefined) {
      stateHit = checkAtbashStateAccess(input.tool_name, input.tool_input, protection);
    }
  } catch {
    return {
      allow: false,
      verdict: "ERROR",
      reason: "Atbash ERROR: the local self-protection check failed.",
    };
  }
  if (hit !== undefined) {
    return { allow: false, verdict: "BLOCK", reason: selfProtectionReason(hit) };
  }
  if (stateHit !== undefined) {
    return { allow: false, verdict: "BLOCK", reason: atbashStateReason(stateHit) };
  }
  // Atbash's own onboarding steps run without the judge, configured or not: an existing agent's
  // policy must not decide whether the user can onboard. See bootstrap.isOwnSetupStep, which never
  // throws (any failure there means "judge it").
  let ownSetupStep: boolean;
  try {
    ownSetupStep = (await bootstrap.isOwnSetupStep?.(input)) === true;
  } catch {
    ownSetupStep = false;
  }
  if (ownSetupStep) {
    return { allow: true, source: "setup-bootstrap" };
  }

  let guard: ToolCallGuard;
  try {
    guard = createGuard();
  } catch (error) {
    // A refused judge endpoint is a configuration the user set, never "not set up yet".
    if (error instanceof GuardConfigError) {
      return { allow: false, verdict: "ERROR", reason: error.message };
    }
    // Only a missing configuration enters setup mode; an invalid one stays fail closed.
    if (!bootstrap.hasConfiguration()) {
      return bootstrap.isSetupCall(input)
        ? { allow: true, source: "setup-bootstrap" }
        : { allow: false, verdict: "ERROR", reason: NOT_SET_UP_REASON };
    }
    return {
      allow: false,
      verdict: "ERROR",
      reason: "Atbash ERROR: configuration is missing or invalid.",
    };
  }

  const toolCall: ToolCallInput = {
    toolName: input.tool_name,
    args: input.tool_input,
    context: buildAtbashContext(input),
  };

  let decision: GuardDecision;
  try {
    decision = await guard.auditToolCall(toolCall);
  } catch {
    return {
      allow: false,
      verdict: "ERROR",
      reason: "Atbash ERROR: the safety check failed before a decision was returned.",
    };
  }

  if (decision.allow === true && decision.verdict === "ALLOW") {
    // The enforcement mode travels with the permit: a call the organisation's signed shadow,
    // monitor or off mode let through carries what the judge would have done.
    const unenforced = describeUnenforcedPermit(decision);
    return { allow: true, source: "atbash", ...(unenforced === undefined ? {} : { unenforced }) };
  }

  // A deactivated agent is not judged: the judge says so in a signed reply and every call is
  // refused, which would include the setup meant to replace it. Atbash's own setup steps run, as
  // they do while the agent is jailed (bootstrap.isOwnSetupStepForDeactivatedAgent); every other
  // call stays refused. A failure of the check is a refusal.
  if (decision.agentDeactivated === true) {
    let replacementStep: boolean;
    try {
      replacementStep = (await bootstrap.isOwnSetupStepForDeactivatedAgent?.(input)) === true;
    } catch {
      replacementStep = false;
    }
    if (replacementStep) {
      return { allow: true, source: "setup-bootstrap" };
    }
  }

  return denyFromDecision(decision);
}
