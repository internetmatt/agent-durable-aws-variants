import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  assertIndependentVerifier,
  computeScopeRevision,
  scoreTrajectory,
} from "../src/index.ts";

describe("@agent-durable/contracts", () => {
  it("computes order-independent scope revisions", () => {
    const a = computeScopeRevision("deploy.prod", { region: "us-east-1", sha: "abc" });
    const b = computeScopeRevision("deploy.prod", { sha: "abc", region: "us-east-1" });
    assert.equal(a, b);
    assert.equal(a.length, 24);
  });

  it("enforces builder !== verifier on outcome receipts", () => {
    assert.doesNotThrow(() =>
      assertIndependentVerifier({ builder: "builder-agent", verifier: "reviewer-agent" }),
    );
    assert.throws(() =>
      assertIndependentVerifier({ builder: "Lead-Agent", verifier: "lead-agent" }),
    );
  });

  it("scores exact, in_order, and any_order tool trajectories", () => {
    assert.equal(scoreTrajectory(["search", "read", "write"], ["search", "read", "write"], "exact").passed, true);
    assert.equal(scoreTrajectory(["search", "read", "write"], ["search", "write"], "exact").passed, false);
    assert.equal(scoreTrajectory(["search", "lint", "write"], ["search", "write"], "in_order").passed, true);
    assert.equal(scoreTrajectory(["write", "search"], ["search", "write"], "in_order").passed, false);
    assert.equal(scoreTrajectory(["write", "search"], ["search", "write"], "any_order").passed, true);
  });
});
