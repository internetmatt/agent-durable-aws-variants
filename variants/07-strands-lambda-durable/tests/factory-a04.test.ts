import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LocalDurableReplayRunner } from "@agent-durable/variant-02-lambda-durable-loop";
import {
  ConditionalRunClaimStore,
  createDurableFactoryRunWorkflow,
  type FactoryDraftPr,
  type OptionalRedisCache,
} from "../src/index.ts";

describe("A04 & Software Factory Scenarios 7 & 8 (claim race, crash pre/post PR, Redis loss)", () => {
  it("Scenario 7: two Spots racing for the same approved run -> exactly one wins", async () => {
    const store = new ConditionalRunClaimStore();
    store.seed({ runId: "run-race", traceId: "tr-race", status: "approved" });

    const [a, b] = await Promise.all([
      store.tryClaim("run-race", "spot-alpha"),
      store.tryClaim("run-race", "spot-beta"),
    ]);

    const winners = [a, b].filter((r) => r.claimed);
    const losers = [a, b].filter((r) => !r.claimed);
    assert.equal(winners.length, 1);
    assert.equal(losers.length, 1);
    assert.equal(store.get("run-race")?.status, "claimed");
  });

  it("Scenario 8a: crash after S3 artifacts before PR -> replays without repeating work and opens 1 PR", async () => {
    const store = new ConditionalRunClaimStore();
    store.seed({ runId: "run-8a", traceId: "tr-8a", status: "claimed", claimedBy: "spot-1" });

    let workCalls = 0;
    let openPrCalls = 0;
    let crashBeforePrOnce = true;
    const prs = new Map<string, FactoryDraftPr>();

    const workflow = createDurableFactoryRunWorkflow({
      claimStore: store,
      executeWorkAndUploadS3: async ({ traceId }) => {
        workCalls += 1;
        return { artifactUri: `s3://factory/${traceId}/patch.diff`, artifactBytes: "diff-v1" };
      },
      findExistingPrByBranch: async (_repo, branch) => prs.get(branch) ?? null,
      openDraftPr: async ({ branch }) => {
        if (crashBeforePrOnce) {
          crashBeforePrOnce = false;
          throw new Error("spot_killed_before_pr");
        }
        openPrCalls += 1;
        const pr: FactoryDraftPr = { number: 42, url: "https://github.com/org/repo/pull/42", branch, draft: true };
        prs.set(branch, pr);
        return pr;
      },
    });

    const runner = new LocalDurableReplayRunner();
    const event = { runId: "run-8a", traceId: "tr-8a", ownerRepo: "org/repo", prompt: "Fix broken link" };

    await assert.rejects(() => runner.invoke(workflow, event), /spot_killed_before_pr/);
    assert.equal(workCalls, 1);
    assert.equal(openPrCalls, 0);

    const resumed = await runner.invoke(workflow, event);
    assert.equal(resumed.status, "completed");
    assert.equal(workCalls, 1, "work must not run again on resume");
    assert.equal(openPrCalls, 1);
    assert.equal(resumed.result.reconciledExistingPr, false);
    assert.equal(resumed.result.pr.number, 42);
    assert.equal(store.get("run-8a")?.status, "pr_opened");
  });

  it("Scenario 8b (A04): crash AFTER GitHub created PR but BEFORE checkpoint committed -> reconciles with 0 duplicate PRs", async () => {
    const store = new ConditionalRunClaimStore();
    store.seed({ runId: "run-8b", traceId: "tr-8b", status: "claimed", claimedBy: "spot-1" });

    let workCalls = 0;
    let openPrCalls = 0;
    let crashRightAfterGithubWrite = true;
    const prs = new Map<string, FactoryDraftPr>();

    const workflow = createDurableFactoryRunWorkflow({
      claimStore: store,
      executeWorkAndUploadS3: async ({ traceId }) => {
        workCalls += 1;
        return { artifactUri: `s3://factory/${traceId}/patch.diff`, artifactBytes: "diff-v2" };
      },
      findExistingPrByBranch: async (_repo, branch) => prs.get(branch) ?? null,
      openDraftPr: async ({ branch }) => {
        openPrCalls += 1;
        const pr: FactoryDraftPr = { number: 99, url: "https://github.com/org/repo/pull/99", branch, draft: true };
        prs.set(branch, pr); // External GitHub side effect succeeded!
        if (crashRightAfterGithubWrite) {
          crashRightAfterGithubWrite = false;
          throw new Error("worker_died_before_checkpoint_commit");
        }
        return pr;
      },
    });

    const runner = new LocalDurableReplayRunner();
    const event = { runId: "run-8b", traceId: "tr-8b", ownerRepo: "org/repo", prompt: "Fix broken link" };

    // Crash occurs AFTER GitHub PR #99 was created, BEFORE durable step checkpoint committed
    await assert.rejects(() => runner.invoke(workflow, event), /worker_died_before_checkpoint_commit/);
    assert.equal(workCalls, 1);
    assert.equal(openPrCalls, 1);

    // Replay reconciles via findExistingPrByBranch -> zero duplicate PR created!
    const resumed = await runner.invoke(workflow, event);
    assert.equal(resumed.status, "completed");
    assert.equal(workCalls, 1);
    assert.equal(openPrCalls, 1, "must NOT open a second PR on replay");
    assert.equal(resumed.result.reconciledExistingPr, true);
    assert.equal(resumed.result.pr.number, 99);
    assert.equal(store.get("run-8b")?.prNumber, 99);
  });

  it("A04 Redis matrix: passes identically with Redis enabled, absent, or crashing mid-run", async () => {
    const kv = new Map<string, string>();
    const healthyRedis: OptionalRedisCache = {
      async get(k) { return kv.get(k) ?? null; },
      async set(k, v) { kv.set(k, v); },
    };
    const crashingRedis: OptionalRedisCache = {
      async get() { throw new Error("ECONNRESET redis lost mid-run"); },
      async set() { throw new Error("ECONNRESET redis lost mid-run"); },
    };

    for (const [label, redisCache] of [
      ["on", healthyRedis],
      ["off", undefined],
      ["lost-mid-run", crashingRedis],
    ] as const) {
      const store = new ConditionalRunClaimStore();
      store.seed({ runId: `run-redis-${label}`, traceId: `tr-redis-${label}`, status: "claimed", claimedBy: "spot-1" });
      const prs = new Map<string, FactoryDraftPr>();

      const workflow = createDurableFactoryRunWorkflow({
        claimStore: store,
        redisCache,
        executeWorkAndUploadS3: async ({ traceId }) => ({
          artifactUri: `s3://factory/${traceId}/out.diff`,
          artifactBytes: "ok",
        }),
        findExistingPrByBranch: async (_r, branch) => prs.get(branch) ?? null,
        openDraftPr: async ({ branch }) => {
          const pr: FactoryDraftPr = { number: 7, url: "https://github.com/org/repo/pull/7", branch, draft: true };
          prs.set(branch, pr);
          return pr;
        },
      });

      const runner = new LocalDurableReplayRunner();
      const res = await runner.invoke(workflow, {
        runId: `run-redis-${label}`,
        traceId: `tr-redis-${label}`,
        ownerRepo: "org/repo",
        prompt: "Test redis resilience",
      });
      assert.equal(res.status, "completed");
      assert.equal(res.result.pr.number, 7);
      assert.equal(store.get(`run-redis-${label}`)?.status, "pr_opened");
    }
  });
});
