import {
  assertIndependentVerifier,
  type DurableStepRunner,
  type OutcomeReceipt,
} from "@agent-durable/contracts";

export interface AdversarialLoopEvent {
  taskId: string;
  prompt: string;
  definitionOfDone: string;
  maxRounds: number;
  builderModel: string;
  judgeModel: string;
}

export interface AdversarialRoundRecord {
  round: number;
  builderOutput: string;
  judgeOutput: string;
  passed: boolean;
}

export interface AdversarialLoopResult {
  taskId: string;
  status: "passed" | "max_rounds";
  rounds: AdversarialRoundRecord[];
  receipt: OutcomeReceipt;
}

export function parseJudgeVerdict(raw: string): boolean {
  const firstLine = raw.trim().split(/\r?\n/, 1)[0] ?? "";
  return /^(?:\*\*|`)?\s*PASS\b/i.test(firstLine);
}

/**
 * Durable adversarial builder -> judge loop.
 * Each builder and judge invocation is wrapped in context.step(), so a transient
 * model gateway 503 or process restart replays completed rounds without re-billing.
 */
export function createDurableAdversarialLoop(deps: {
  complete: (model: string, role: "builder" | "judge", prompt: string) => Promise<string>;
}) {
  return async (
    event: AdversarialLoopEvent,
    context: DurableStepRunner,
  ): Promise<AdversarialLoopResult> => {
    const startedAt = Date.now();
    const rounds: AdversarialRoundRecord[] = [];
    let lastFeedback = "";

    for (let round = 1; round <= event.maxRounds; round += 1) {
      const builderPrompt = lastFeedback
        ? `Task: ${event.prompt}\nDoD: ${event.definitionOfDone}\nPrevious feedback: ${lastFeedback}`
        : `Task: ${event.prompt}\nDoD: ${event.definitionOfDone}`;

      const builderOutput = await context.step(`round-${round}-builder`, () =>
        deps.complete(event.builderModel, "builder", builderPrompt),
      );
      const judgeOutput = await context.step(`round-${round}-judge`, () =>
        deps.complete(
          event.judgeModel,
          "judge",
          `DoD: ${event.definitionOfDone}\nCandidate:\n${builderOutput}`,
        ),
      );

      const passed = parseJudgeVerdict(judgeOutput);
      rounds.push({ round, builderOutput, judgeOutput, passed });

      if (passed) {
        const receipt: OutcomeReceipt = {
          receiptId: `rcpt-${event.taskId}`,
          taskId: event.taskId,
          taskClass: "code",
          harness: "durable-adversarial-loop",
          model: event.builderModel,
          builder: `builder:${event.builderModel}`,
          verifier: `judge:${event.judgeModel}`,
          passedFirstTry: round === 1,
          accepted: true,
          reviewFindings: round - 1,
          tokens: rounds.length * 300,
          costUsd: rounds.length * 0.001,
          latencyMs: Date.now() - startedAt,
          trajectory: [],
          recordedAt: new Date().toISOString(),
        };
        assertIndependentVerifier(receipt);
        return { taskId: event.taskId, status: "passed", rounds, receipt };
      }

      lastFeedback = judgeOutput;
    }

    const receipt: OutcomeReceipt = {
      receiptId: `rcpt-${event.taskId}`,
      taskId: event.taskId,
      taskClass: "code",
      harness: "durable-adversarial-loop",
      model: event.builderModel,
      builder: `builder:${event.builderModel}`,
      verifier: `judge:${event.judgeModel}`,
      passedFirstTry: false,
      accepted: false,
      reviewFindings: rounds.length,
      tokens: rounds.length * 300,
      costUsd: rounds.length * 0.001,
      latencyMs: Date.now() - startedAt,
      trajectory: [],
      recordedAt: new Date().toISOString(),
    };
    assertIndependentVerifier(receipt);
    return { taskId: event.taskId, status: "max_rounds", rounds, receipt };
  };
}
