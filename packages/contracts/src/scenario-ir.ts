import { sha256Hex, type ToolTrajectorySpan } from "./index.js";

export const SCENARIO_IR_VERSION = "scenario.ir.v1" as const;

/**
 * Typed runner destinations per ROCKIE-20261223-003 / 004:
 * - "replay": Projecto native runtime/trace & replay layer (historically `@projecto/theater`
 *   until an approved package rename lands).
 * - "playwright": Web UI runner (`trace.zip` + `video.mp4` + `weave-trace.jsonl`).
 * - "maestro": Mobile UI flow runner (iOS/Android commands + screenshots).
 * - "api": Backend / durable workflow / policy / storage contract assertions.
 */
export type StepRunnerKind = "replay" | "playwright" | "maestro" | "api";
export type GherkinKeyword = "Given" | "When" | "Then" | "And" | "But";

export interface StepDefinitionContract {
  readonly id: string;
  readonly pattern: RegExp;
  readonly runner: StepRunnerKind;
  readonly adapterVersion: string;
  /** True when the step validates UI rendering only (never counts as backend authority proof). */
  readonly uiProofOnly: boolean;
  readonly extractParams?: (match: RegExpMatchArray) => Record<string, unknown>;
}

export interface ScenarioStepIR {
  readonly stepId: string;
  readonly lineNumber: number;
  readonly keyword: GherkinKeyword;
  readonly text: string;
  readonly contractId: string;
  readonly runner: StepRunnerKind;
  readonly adapterVersion: string;
  readonly uiProofOnly: boolean;
  readonly params: Record<string, unknown>;
}

export interface ScenarioIR {
  readonly schema: typeof SCENARIO_IR_VERSION;
  readonly feature: string;
  readonly scenarioId: string;
  readonly name: string;
  readonly steps: ScenarioStepIR[];
}

export interface StepExecutionReceipt {
  readonly scenarioId: string;
  readonly stepId: string;
  readonly runId: string;
  readonly ticketId: string;
  readonly revisionSha: string;
  readonly runner: StepRunnerKind;
  readonly adapterVersion: string;
  readonly uiProofOnly: boolean;
  readonly status: "passed" | "failed" | "skipped";
  readonly inputsDigest: string;
  readonly outputsDigest: string;
  readonly sanitizedEvidenceUri?: string;
  readonly evidenceSha256?: string;
  readonly durationMs: number;
}

export class UnknownStepError extends Error {
  constructor(
    readonly scenarioName: string,
    readonly lineNumber: number,
    readonly stepText: string,
  ) {
    super(`Unknown Gherkin step at line ${lineNumber} in "${scenarioName}": "${stepText}"`);
    this.name = "UnknownStepError";
  }
}

export class AmbiguousStepError extends Error {
  constructor(
    readonly scenarioName: string,
    readonly lineNumber: number,
    readonly stepText: string,
    readonly matchedContractIds: string[],
  ) {
    super(
      `Ambiguous Gherkin step at line ${lineNumber} in "${scenarioName}": "${stepText}" matched [${matchedContractIds.join(", ")}]`,
    );
    this.name = "AmbiguousStepError";
  }
}

const STEP_RE = /^(Given|When|Then|And|But)\s+(.+)$/;

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

function resolveStep(
  scenarioName: string,
  lineNumber: number,
  keyword: GherkinKeyword,
  text: string,
  stepIndex: number,
  registry: readonly StepDefinitionContract[],
): ScenarioStepIR {
  const matches: Array<{ contract: StepDefinitionContract; match: RegExpMatchArray }> = [];
  for (const contract of registry) {
    const m = text.match(contract.pattern);
    if (m) matches.push({ contract, match: m });
  }
  if (matches.length === 0) {
    throw new UnknownStepError(scenarioName, lineNumber, text);
  }
  if (matches.length > 1) {
    throw new AmbiguousStepError(
      scenarioName,
      lineNumber,
      text,
      matches.map((x) => x.contract.id),
    );
  }
  const { contract, match } = matches[0]!;
  return {
    stepId: `${slugify(scenarioName)}#s${stepIndex}`,
    lineNumber,
    keyword,
    text,
    contractId: contract.id,
    runner: contract.runner,
    adapterVersion: contract.adapterVersion,
    uiProofOnly: contract.uiProofOnly,
    params: contract.extractParams ? contract.extractParams(match) : {},
  };
}

/**
 * Parses a Gherkin `.feature` document into versioned, typed Scenario IR.
 * Fails closed on unknown or ambiguous steps so unverified prose never silently passes.
 */
export function parseGherkinToScenarioIR(
  featureText: string,
  registry: readonly StepDefinitionContract[],
): ScenarioIR[] {
  const lines = featureText.split(/\r?\n/);
  let featureName = "Unnamed Feature";
  let mode: "none" | "background" | "scenario" = "none";
  let currentScenarioName = "";
  const backgroundRaw: Array<{ lineNumber: number; keyword: GherkinKeyword; text: string }> = [];
  const scenariosRaw: Array<{
    name: string;
    steps: Array<{ lineNumber: number; keyword: GherkinKeyword; text: string }>;
  }> = [];

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    const lineNumber = i + 1;
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("@")) continue;

    if (trimmed.startsWith("Feature:")) {
      featureName = trimmed.slice("Feature:".length).trim();
      mode = "none";
      continue;
    }
    if (trimmed.startsWith("Background:")) {
      mode = "background";
      continue;
    }
    if (trimmed.startsWith("Scenario:")) {
      currentScenarioName = trimmed.slice("Scenario:".length).trim();
      scenariosRaw.push({ name: currentScenarioName, steps: [] });
      mode = "scenario";
      continue;
    }

    const stepMatch = trimmed.match(STEP_RE);
    if (!stepMatch) continue;
    const entry = {
      lineNumber,
      keyword: stepMatch[1] as GherkinKeyword,
      text: stepMatch[2]!.trim(),
    };
    if (mode === "background") {
      backgroundRaw.push(entry);
    } else if (mode === "scenario" && scenariosRaw.length > 0) {
      scenariosRaw[scenariosRaw.length - 1]!.steps.push(entry);
    }
  }

  return scenariosRaw.map((raw, idx) => {
    const combined = [...backgroundRaw, ...raw.steps];
    const steps = combined.map((s, stepIdx) =>
      resolveStep(raw.name, s.lineNumber, s.keyword, s.text, stepIdx + 1, registry),
    );
    return {
      schema: SCENARIO_IR_VERSION,
      feature: featureName,
      scenarioId: `sc-${String(idx + 1).padStart(2, "0")}-${slugify(raw.name)}`,
      name: raw.name,
      steps,
    };
  });
}

// ─── Typed Replay / Playwright / Maestro Normalization ───────────────────────

export interface ReplayStepEvidence {
  readonly index: number;
  readonly runner: "playwright" | "maestro";
  readonly action: string;
  readonly target: string;
  readonly status: "ok" | "error";
  readonly offsetMs: number;
  readonly durationMs: number;
  readonly uiProofOnly: true;
  readonly evidenceDigest: string;
}

export interface PlaywrightSandboxBundle {
  readonly runId: string;
  readonly startedAtEpochMs: number;
  readonly traceUrl?: string;
  readonly videoUrl?: string;
  readonly events: Array<{
    tsMs: number;
    action: string;
    target?: string;
    status?: string;
    durationMs?: number;
  }>;
}

export interface MaestroFlowReport {
  readonly runId: string;
  readonly flowName: string;
  readonly platform: "ios" | "android";
  readonly startedAtEpochMs: number;
  readonly commands: Array<{
    command: string;
    target: string;
    status: "COMPLETED" | "FAILED";
    startedAtMs: number;
    durationMs: number;
    screenshotSha256?: string;
  }>;
}

/** Normalizes a Playwright SandboxRecordingBundle (Projecto U3 shape) into Replay evidence + trajectory spans. */
export function normalizePlaywrightBundle(bundle: PlaywrightSandboxBundle): {
  evidence: ReplayStepEvidence[];
  trajectory: ToolTrajectorySpan[];
} {
  const evidence: ReplayStepEvidence[] = bundle.events.map((ev, index) => {
    const status = ev.status === "fail" || ev.status === "error" ? "error" : "ok";
    const target = ev.target ?? "";
    return {
      index,
      runner: "playwright",
      action: ev.action,
      target,
      status,
      offsetMs: Math.max(0, ev.tsMs - bundle.startedAtEpochMs),
      durationMs: ev.durationMs ?? 0,
      uiProofOnly: true,
      evidenceDigest: sha256Hex({ runId: bundle.runId, index, action: ev.action, target, status }).slice(0, 16),
    };
  });
  const trajectory: ToolTrajectorySpan[] = evidence.map((e) => ({
    index: e.index,
    callId: `pw-${bundle.runId}-${e.index}`,
    toolName: `playwright.${e.action}`,
    status: e.status,
    durationMs: e.durationMs,
    inputDigest: sha256Hex(e.target).slice(0, 16),
    outputDigest: e.evidenceDigest,
  }));
  return { evidence, trajectory };
}

/** Normalizes a Maestro mobile flow report into Replay evidence + trajectory spans. */
export function normalizeMaestroReport(report: MaestroFlowReport): {
  evidence: ReplayStepEvidence[];
  trajectory: ToolTrajectorySpan[];
} {
  const evidence: ReplayStepEvidence[] = report.commands.map((cmd, index) => {
    const status = cmd.status === "COMPLETED" ? "ok" : "error";
    return {
      index,
      runner: "maestro",
      action: cmd.command,
      target: cmd.target,
      status,
      offsetMs: Math.max(0, cmd.startedAtMs - report.startedAtEpochMs),
      durationMs: cmd.durationMs,
      uiProofOnly: true,
      evidenceDigest: (
        cmd.screenshotSha256 ?? sha256Hex({ runId: report.runId, platform: report.platform, index, cmd: cmd.command })
      ).slice(0, 16),
    };
  });
  const trajectory: ToolTrajectorySpan[] = evidence.map((e) => ({
    index: e.index,
    callId: `maestro-${report.platform}-${report.runId}-${e.index}`,
    toolName: `maestro.${e.action}`,
    status: e.status,
    durationMs: e.durationMs,
    inputDigest: sha256Hex(e.target).slice(0, 16),
    outputDigest: e.evidenceDigest,
  }));
  return { evidence, trajectory };
}
