import crypto from "node:crypto";
import {
  LocalRealtimeVoiceController,
  assertVoiceMutationBlocked,
  computeScopeRevision,
  normalizeMaestroReport,
  normalizePlaywrightBundle,
  parseGherkinToScenarioIR,
  sha256Hex,
  type EvidenceLevel,
  type MaestroFlowReport,
  type PlaywrightSandboxBundle,
  type ReplayStepEvidence,
  type ScenarioIR,
  type StepDefinitionContract,
  type StepExecutionReceipt,
  type StepRunnerKind,
  type VoiceAuthority,
} from "@agent-durable/contracts";

export interface DurableScenarioRecord {
  readonly durableScenarioId: string;
  readonly feature: string;
  readonly name: string;
  readonly contentSha256: string;
  readonly ir: ScenarioIR;
  readonly groomRevision: number;
  readonly runners: readonly StepRunnerKind[];
  readonly riskTier: "low" | "medium" | "high";
  readonly acceptanceNotes: string;
  readonly evidenceLevel: EvidenceLevel;
  readonly owner: string;
  readonly lastRunReceipts: readonly StepExecutionReceipt[];
  readonly updatedAt: string;
}

export interface ScenarioExecutionResult {
  readonly durableScenarioId: string;
  readonly runId: string;
  readonly evidence: readonly ReplayStepEvidence[];
  readonly receipts: readonly StepExecutionReceipt[];
}

export type PipelineStage = "build" | "test" | "deploy" | "runtime_verify";

export interface PipelineStageCheckpoint {
  readonly stage: PipelineStage;
  readonly status: "completed" | "awaiting_approval";
  readonly completedAt: string;
  readonly digest: string;
  readonly approvalId?: string;
  readonly scopeRevision?: string;
}

export interface PipelineRunRecord {
  readonly runId: string;
  readonly targetRef: string;
  readonly stages: Record<string, PipelineStageCheckpoint>;
}

const DEFAULT_STEP_REGISTRY: readonly StepDefinitionContract[] = [
  { id: "given.any", pattern: /^(.+)$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false },
];

export function computeDurableScenarioId(feature: string, name: string): string {
  return `sc-${sha256Hex(`${feature.trim()}::${name.trim()}`).slice(0, 12)}`;
}

export class DurableScenarioStore {
  private readonly records = new Map<string, DurableScenarioRecord>();
  private readonly nowIso: () => string;

  constructor(nowIso?: () => string) {
    this.nowIso = nowIso ?? (() => new Date().toISOString());
  }

  discover(input: {
    featureText: string;
    registry?: readonly StepDefinitionContract[];
  }): DurableScenarioRecord[] {
    const registry = input.registry && input.registry.length > 0 ? input.registry : DEFAULT_STEP_REGISTRY;
    const parsed = parseGherkinToScenarioIR(input.featureText, registry);
    const out: DurableScenarioRecord[] = [];
    for (const ir of parsed) {
      const durableScenarioId = computeDurableScenarioId(ir.feature, ir.name);
      const contentSha256 = sha256Hex(ir);
      const existing = this.records.get(durableScenarioId);
      const runners = [...new Set(ir.steps.map((s) => s.runner))];
      const record: DurableScenarioRecord = {
        durableScenarioId,
        feature: ir.feature,
        name: ir.name,
        contentSha256,
        ir,
        groomRevision: existing?.groomRevision ?? 0,
        runners: existing ? existing.runners : runners,
        riskTier: existing?.riskTier ?? "low",
        acceptanceNotes: existing?.acceptanceNotes ?? "",
        evidenceLevel: existing?.evidenceLevel ?? "fixture",
        owner: existing?.owner ?? "unassigned",
        lastRunReceipts: existing?.lastRunReceipts ?? [],
        updatedAt: this.nowIso(),
      };
      this.records.set(durableScenarioId, record);
      out.push(record);
    }
    return out;
  }

  list(): DurableScenarioRecord[] {
    return [...this.records.values()];
  }

  get(durableScenarioId: string): DurableScenarioRecord | undefined {
    return this.records.get(durableScenarioId);
  }

  groom(input: {
    durableScenarioId: string;
    runners?: readonly StepRunnerKind[];
    riskTier?: "low" | "medium" | "high";
    acceptanceNotes?: string;
    evidenceLevel?: EvidenceLevel;
    owner?: string;
  }): DurableScenarioRecord {
    const existing = this.records.get(input.durableScenarioId);
    if (!existing) {
      throw new Error(`scenario_not_found:${input.durableScenarioId}`);
    }
    const updated: DurableScenarioRecord = {
      ...existing,
      groomRevision: existing.groomRevision + 1,
      runners: input.runners ? [...new Set(input.runners)] : existing.runners,
      riskTier: input.riskTier ?? existing.riskTier,
      acceptanceNotes: input.acceptanceNotes ?? existing.acceptanceNotes,
      evidenceLevel: input.evidenceLevel ?? existing.evidenceLevel,
      owner: input.owner ?? existing.owner,
      updatedAt: this.nowIso(),
    };
    this.records.set(updated.durableScenarioId, updated);
    return updated;
  }

  execute(input: {
    durableScenarioId: string;
    runId?: string;
    revisionSha?: string;
    playwrightBundle?: PlaywrightSandboxBundle;
    maestroReport?: MaestroFlowReport;
  }): ScenarioExecutionResult {
    const existing = this.records.get(input.durableScenarioId);
    if (!existing) {
      throw new Error(`scenario_not_found:${input.durableScenarioId}`);
    }
    const runId = input.runId ?? `run-${crypto.randomUUID().slice(0, 8)}`;
    const revisionSha = input.revisionSha ?? existing.contentSha256.slice(0, 12);
    const evidence: ReplayStepEvidence[] = [];
    const receipts: StepExecutionReceipt[] = [];

    if (input.playwrightBundle) {
      const normalized = normalizePlaywrightBundle(input.playwrightBundle);
      evidence.push(...normalized.evidence);
      for (const item of normalized.evidence) {
        receipts.push({
          scenarioId: existing.durableScenarioId,
          stepId: `${existing.durableScenarioId}#pw-${item.index}`,
          runId,
          ticketId: existing.durableScenarioId,
          revisionSha,
          runner: "playwright",
          adapterVersion: "1.0.0",
          uiProofOnly: true,
          status: item.status === "ok" ? "passed" : "failed",
          inputsDigest: sha256Hex(item.target).slice(0, 16),
          outputsDigest: item.evidenceDigest,
          durationMs: item.durationMs,
        });
      }
    }

    if (input.maestroReport) {
      const normalized = normalizeMaestroReport(input.maestroReport);
      evidence.push(...normalized.evidence);
      for (const item of normalized.evidence) {
        receipts.push({
          scenarioId: existing.durableScenarioId,
          stepId: `${existing.durableScenarioId}#maestro-${item.index}`,
          runId,
          ticketId: existing.durableScenarioId,
          revisionSha,
          runner: "maestro",
          adapterVersion: "1.0.0",
          uiProofOnly: true,
          status: item.status === "ok" ? "passed" : "failed",
          inputsDigest: sha256Hex(item.target).slice(0, 16),
          outputsDigest: item.evidenceDigest,
          durationMs: item.durationMs,
        });
      }
    }

    this.records.set(existing.durableScenarioId, {
      ...existing,
      lastRunReceipts: receipts,
      updatedAt: this.nowIso(),
    });
    return { durableScenarioId: existing.durableScenarioId, runId, evidence, receipts };
  }
}

export class DurablePipelineController {
  private readonly runs = new Map<string, PipelineRunRecord>();
  private readonly nowIso: () => string;

  constructor(nowIso?: () => string) {
    this.nowIso = nowIso ?? (() => new Date().toISOString());
  }

  runStage(input: {
    runId: string;
    targetRef: string;
    stage: PipelineStage;
    authority?: VoiceAuthority;
    approval?: { approvalId: string; scopeRevision: string };
    parkApproval: (packet: {
      sessionId: string;
      action: string;
      prompt: string;
      scopeRevision: string;
    }) => { approvalId: string; scopeRevision: string };
  }): {
    status: "completed" | "awaiting_approval";
    replayed: boolean;
    stage: PipelineStage;
    scopeRevision?: string;
    approvalId?: string;
    run: PipelineRunRecord;
  } {
    const existingRun: PipelineRunRecord = this.runs.get(input.runId) ?? {
      runId: input.runId,
      targetRef: input.targetRef,
      stages: {},
    };
    const existingStage = existingRun.stages[input.stage];
    if (existingStage?.status === "completed") {
      return {
        status: "completed",
        replayed: true,
        stage: input.stage,
        run: existingRun,
      };
    }

    const gated = input.stage === "deploy" || input.stage === "runtime_verify";
    if (gated) {
      if (input.authority === "spoken_untrusted") {
        assertVoiceMutationBlocked("spoken_untrusted", `pipeline.${input.stage}`);
      }
      const action = `pipeline.${input.stage}`;
      const expectedScope = computeScopeRevision(action, {
        runId: input.runId,
        targetRef: input.targetRef,
        stage: input.stage,
      });
      if (!input.approval || input.approval.scopeRevision !== expectedScope) {
        const parked = input.parkApproval({
          sessionId: input.runId,
          action,
          prompt: `Approve ${input.stage} for run ${input.runId} (${input.targetRef})`,
          scopeRevision: expectedScope,
        });
        const nextRun: PipelineRunRecord = {
          ...existingRun,
          stages: {
            ...existingRun.stages,
            [input.stage]: {
              stage: input.stage,
              status: "awaiting_approval",
              completedAt: this.nowIso(),
              digest: expectedScope,
              approvalId: parked.approvalId,
              scopeRevision: parked.scopeRevision,
            },
          },
        };
        this.runs.set(input.runId, nextRun);
        return {
          status: "awaiting_approval",
          replayed: false,
          stage: input.stage,
          approvalId: parked.approvalId,
          scopeRevision: parked.scopeRevision,
          run: nextRun,
        };
      }
    }

    const digest = sha256Hex({ runId: input.runId, targetRef: input.targetRef, stage: input.stage }).slice(0, 16);
    const nextRun: PipelineRunRecord = {
      ...existingRun,
      stages: {
        ...existingRun.stages,
        [input.stage]: {
          stage: input.stage,
          status: "completed",
          completedAt: this.nowIso(),
          digest,
        },
      },
    };
    this.runs.set(input.runId, nextRun);
    return {
      status: "completed",
      replayed: false,
      stage: input.stage,
      run: nextRun,
    };
  }
}

export function createVoiceControllerMap() {
  const controllers = new Map<string, LocalRealtimeVoiceController>();
  const lastEvents = new Map<string, string[]>();

  function getOrCreate(key: string): { controller: LocalRealtimeVoiceController; events: string[] } {
    let controller = controllers.get(key);
    let events = lastEvents.get(key);
    if (!controller || !events) {
      events = [];
      const bucket = events;
      controller = new LocalRealtimeVoiceController({
        callbacks: {
          duck: (gain, rampMs) => bucket.push(`duck:${gain}:${rampMs}`),
          flush: () => bucket.push("flush"),
          cancelServerResponse: (id) => bucket.push(`cancel:${id}`),
        },
      });
      controllers.set(key, controller);
      lastEvents.set(key, bucket);
    }
    return { controller, events };
  }

  return { getOrCreate };
}
