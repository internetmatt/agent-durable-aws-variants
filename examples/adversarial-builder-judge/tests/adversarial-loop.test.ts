import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LocalDurableReplayRunner } from "@agent-durable/variant-02-lambda-durable-loop";
import { createDurableAdversarialLoop } from "../src/index.ts";
import { assertAdversarialSmokePassed } from "../src/live-smoke.ts";

describe("Example: Durable Adversarial Builder -> Judge Loop", () => {
  it("replays round 1 from checkpoint after a transient round 2 error", async () => {
    const calls: string[] = [];
    let failRound2Once = true;

    const loop = createDurableAdversarialLoop({
      complete: async (_model, role, prompt) => {
        calls.push(`${role}:${calls.length + 1}`);
        if (role === "builder" && !prompt.includes("Previous feedback")) {
          return "hello";
        }
        if (role === "judge" && prompt.includes("hello")) {
          return "FAIL: output must contain PONG";
        }
        if (role === "builder") {
          if (failRound2Once) {
            failRound2Once = false;
            throw new Error("gateway_503");
          }
          return "PONG";
        }
        return "PASS: contains PONG";
      },
    });

    const runner = new LocalDurableReplayRunner();
    const event = {
      taskId: "adv-1",
      prompt: "Reply PONG",
      definitionOfDone: "Output contains PONG",
      maxRounds: 3,
      builderModel: "builder-v1",
      judgeModel: "judge-v1",
    };

    // First attempt completes round 1 (builder + judge) then hits transient 503 on round 2 builder
    await assert.rejects(() => runner.invoke(loop, event), /gateway_503/);
    assert.deepEqual(calls, ["builder:1", "judge:2", "builder:3"]);

    // Replay skips checkpointed round-1-builder and round-1-judge, completes round 2
    const resumed = await runner.invoke(loop, event);
    assert.equal(resumed.status, "completed");
    assert.equal(resumed.result.status, "passed");
    assert.equal(resumed.result.rounds.length, 2);
    assert.equal(resumed.result.receipt.accepted, true);
    assert.equal(resumed.result.receipt.passedFirstTry, false);
    // Only round-2 builder + round-2 judge ran on replay (2 additional calls, not 4)
    assert.equal(calls.length, 5);
  });

  it("fails the smoke assertion when the judge rejects every round", () => {
    assert.doesNotThrow(() =>
      assertAdversarialSmokePassed({
        status: "passed",
        rounds: [{ round: 1 }],
        receipt: { accepted: true },
      }),
    );
    assert.throws(
      () =>
        assertAdversarialSmokePassed({
          status: "max_rounds",
          rounds: [{ round: 1 }, { round: 2 }],
          receipt: { accepted: false },
        }),
      /Adversarial smoke failed: status=max_rounds, accepted=false, rounds=2/,
    );
  });
});
