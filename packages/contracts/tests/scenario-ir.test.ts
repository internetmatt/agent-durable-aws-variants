import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AmbiguousStepError,
  SCENARIO_IR_VERSION,
  UnknownStepError,
  normalizeMaestroReport,
  normalizePlaywrightBundle,
  parseGherkinToScenarioIR,
  type StepDefinitionContract,
} from "../src/index.ts";

const FACTORY_14_SCENARIOS = `
Feature: Durable software factory
  Background:
    Given the factory keeps runs in DynamoDB and artifacts in S3
    And approvals and updates go to Slack
    And pull requests go to GitHub as Iggy

  Scenario: A request waits for approval in Slack
    When Iggy is asked to "fix the broken sites link"
    Then a run is stored as "awaiting_approval" with a trace id
    And Slack shows an approval card with Approve and Reject

  Scenario: Approving in Slack produces a draft pull request
    Given a run awaiting approval
    When an operator taps Approve in Slack
    Then a Spot claims the run and does the work
    And the work's artifacts are saved in S3 under the trace id
    And a draft pull request is opened on an "iggy/" branch with the trace id
    And the Slack thread says the pull request is ready for review
    And the run is "pr_opened"

  Scenario: Rejecting stops the run
    Given a run awaiting approval
    When an operator taps Reject in Slack
    Then the run is "rejected"
    And no work is done and no pull request is opened

  Scenario: Forged or unsigned Slack requests are refused
    Given a run awaiting approval
    When an approval arrives with a bad Slack signature
    Then it is refused and the run is still "awaiting_approval"

  Scenario: Only approvers can approve
    Given a run awaiting approval
    When someone not on the approver list taps Approve
    Then it is refused and the run is still "awaiting_approval"

  Scenario: Slack retries the same tap
    Given a run awaiting approval
    When the same Approve is delivered twice
    Then the run is approved once and only one pull request is opened

  Scenario: Two Spots race for the same run
    Given an approved run
    When two Spots try to claim it at the same time
    Then exactly one Spot gets it

  Scenario: A Spot crashes after the work but before the pull request
    Given a Spot did the work and saved artifacts, then crashed
    When another Spot resumes the run
    Then the work is not done again
    And exactly one pull request is opened

  Scenario: Approvals expire
    Given a run awaiting approval for longer than its timeout
    When the factory sweeps
    Then the run is "expired" and Slack says so

  Scenario: The factory never merges
    Then the factory has no way to merge a pull request

  Scenario: A Linear issue starts one run
    When a Linear issue is labelled for Iggy
    Then one run is created with the issue as its source
    And labelling it again does not create a second run
    And the Linear issue links to the Slack approval

  Scenario: A Sentry issue proposes a fix
    When Sentry reports a new issue in projecto
    Then a run is created awaiting approval with the Sentry issue as its source

  Scenario: Linear and Sentry follow the run
    Given a run with a Linear source
    When the draft pull request is opened
    Then the Linear issue shows the pull request link and the trace id

  Scenario: Factory errors reach Sentry with the trace id
    When a Spot fails a step
    Then Sentry gets the error tagged with the run's trace id
    And the run keeps its last checkpoint
`;

const FACTORY_REGISTRY: StepDefinitionContract[] = [
  { id: "bg.storage", pattern: /^the factory keeps runs in DynamoDB and artifacts in S3$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false },
  { id: "bg.slack", pattern: /^approvals and updates go to Slack$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false },
  { id: "bg.github", pattern: /^pull requests go to GitHub as Iggy$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false },
  { id: "intake.request", pattern: /^Iggy is asked to "([^"]+)"$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false, extractParams: (m) => ({ prompt: m[1] }) },
  { id: "run.stored", pattern: /^a run is stored as "([^"]+)" with a trace id$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false, extractParams: (m) => ({ status: m[1] }) },
  { id: "slack.card", pattern: /^Slack shows an approval card with Approve and Reject$/, runner: "playwright", adapterVersion: "1.0.0", uiProofOnly: true },
  { id: "given.awaiting", pattern: /^a run awaiting approval$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false },
  { id: "slack.tap", pattern: /^an operator taps (Approve|Reject) in Slack$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false, extractParams: (m) => ({ action: m[1] }) },
  { id: "spot.claim_work", pattern: /^a Spot claims the run and does the work$/, runner: "replay", adapterVersion: "1.0.0", uiProofOnly: false },
  { id: "s3.artifacts", pattern: /^the work's artifacts are saved in S3 under the trace id$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false },
  { id: "gh.draft_pr", pattern: /^a draft pull request is opened on an "([^"]+)" branch with the trace id$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false, extractParams: (m) => ({ prefix: m[1] }) },
  { id: "slack.ready", pattern: /^the Slack thread says the pull request is ready for review$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false },
  { id: "run.status", pattern: /^the run is "([^"]+)"$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false, extractParams: (m) => ({ status: m[1] }) },
  { id: "reject.no_work", pattern: /^no work is done and no pull request is opened$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false },
  { id: "slack.bad_sig", pattern: /^an approval arrives with a bad Slack signature$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false },
  { id: "approval.refused", pattern: /^it is refused and the run is still "([^"]+)"$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false, extractParams: (m) => ({ status: m[1] }) },
  { id: "slack.unauth", pattern: /^someone not on the approver list taps Approve$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false },
  { id: "slack.dup", pattern: /^the same Approve is delivered twice$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false },
  { id: "pr.once", pattern: /^the run is approved once and only one pull request is opened$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false },
  { id: "given.approved", pattern: /^an approved run$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false },
  { id: "spot.race", pattern: /^two Spots try to claim it at the same time$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false },
  { id: "spot.one_wins", pattern: /^exactly one Spot gets it$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false },
  { id: "given.crashed_pre_pr", pattern: /^a Spot did the work and saved artifacts, then crashed$/, runner: "replay", adapterVersion: "1.0.0", uiProofOnly: false },
  { id: "spot.resumes", pattern: /^another Spot resumes the run$/, runner: "replay", adapterVersion: "1.0.0", uiProofOnly: false },
  { id: "work.not_repeated", pattern: /^the work is not done again$/, runner: "replay", adapterVersion: "1.0.0", uiProofOnly: false },
  { id: "pr.exactly_one", pattern: /^exactly one pull request is opened$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false },
  { id: "given.expired", pattern: /^a run awaiting approval for longer than its timeout$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false },
  { id: "factory.sweep", pattern: /^the factory sweeps$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false },
  { id: "run.expired_slack", pattern: /^the run is "expired" and Slack says so$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false },
  { id: "factory.no_merge", pattern: /^the factory has no way to merge a pull request$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false },
  { id: "linear.labelled", pattern: /^a Linear issue is labelled for Iggy$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false },
  { id: "linear.one_run", pattern: /^one run is created with the issue as its source$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false },
  { id: "linear.idempotent", pattern: /^labelling it again does not create a second run$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false },
  { id: "linear.links_slack", pattern: /^the Linear issue links to the Slack approval$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false },
  { id: "sentry.new_issue", pattern: /^Sentry reports a new issue in projecto$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false },
  { id: "sentry.run_created", pattern: /^a run is created awaiting approval with the Sentry issue as its source$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false },
  { id: "given.linear_source", pattern: /^a run with a Linear source$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false },
  { id: "when.draft_pr_opened", pattern: /^the draft pull request is opened$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false },
  { id: "linear.shows_pr", pattern: /^the Linear issue shows the pull request link and the trace id$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false },
  { id: "spot.fails_step", pattern: /^a Spot fails a step$/, runner: "replay", adapterVersion: "1.0.0", uiProofOnly: false },
  { id: "sentry.tagged_error", pattern: /^Sentry gets the error tagged with the run's trace id$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false },
  { id: "run.keeps_checkpoint", pattern: /^the run keeps its last checkpoint$/, runner: "replay", adapterVersion: "1.0.0", uiProofOnly: false },
];

describe("Typed Gherkin -> Scenario IR + Playwright/Maestro/Replay mapping", () => {
  it("parses all 14 software-factory.feature scenarios into scenario.ir.v1", () => {
    const scenarios = parseGherkinToScenarioIR(FACTORY_14_SCENARIOS, FACTORY_REGISTRY);
    assert.equal(scenarios.length, 14);
    assert.equal(scenarios[0]?.schema, SCENARIO_IR_VERSION);
    assert.equal(scenarios[0]?.steps.find((s) => s.contractId === "slack.card")?.uiProofOnly, true);
    assert.equal(scenarios[7]?.name, "A Spot crashes after the work but before the pull request");
    assert.ok(scenarios[7]?.steps.some((s) => s.runner === "replay" && s.contractId === "work.not_repeated"));
  });

  it("fails closed on unknown or ambiguous Gherkin steps", () => {
    assert.throws(
      () =>
        parseGherkinToScenarioIR(
          `Feature: Strict\n  Scenario: Unknown\n    When an unregistered step runs\n`,
          FACTORY_REGISTRY,
        ),
      UnknownStepError,
    );

    const ambiguousRegistry: StepDefinitionContract[] = [
      { id: "a", pattern: /^do (.+)$/, runner: "api", adapterVersion: "1.0.0", uiProofOnly: false },
      { id: "b", pattern: /^do work$/, runner: "replay", adapterVersion: "1.0.0", uiProofOnly: false },
    ];
    assert.throws(
      () =>
        parseGherkinToScenarioIR(
          `Feature: Strict\n  Scenario: Ambiguous\n    When do work\n`,
          ambiguousRegistry,
        ),
      AmbiguousStepError,
    );
  });

  it("normalizes Playwright bundles and Maestro mobile reports into Replay evidence + trajectory spans", () => {
    const pw = normalizePlaywrightBundle({
      runId: "pw-run-1",
      startedAtEpochMs: 1000,
      events: [
        { tsMs: 1200, action: "goto", target: "/approvals", status: "pass", durationMs: 200 },
        { tsMs: 1500, action: "click", target: "Approve", status: "pass", durationMs: 50 },
      ],
    });
    assert.equal(pw.evidence.length, 2);
    assert.equal(pw.evidence[0]?.uiProofOnly, true);
    assert.deepEqual(
      pw.trajectory.map((t) => t.toolName),
      ["playwright.goto", "playwright.click"],
    );

    const maestro = normalizeMaestroReport({
      runId: "m-run-1",
      flowName: "approve-in-mobile-shell",
      platform: "ios",
      startedAtEpochMs: 2000,
      commands: [
        { command: "launchApp", target: "com.projecto.mobile", status: "COMPLETED", startedAtMs: 2050, durationMs: 400 },
        { command: "tapOn", target: "Approve", status: "COMPLETED", startedAtMs: 2500, durationMs: 80 },
      ],
    });
    assert.equal(maestro.evidence.length, 2);
    assert.equal(maestro.evidence[1]?.runner, "maestro");
    assert.equal(maestro.evidence[1]?.uiProofOnly, true);
    assert.deepEqual(
      maestro.trajectory.map((t) => t.toolName),
      ["maestro.launchApp", "maestro.tapOn"],
    );
  });
});
