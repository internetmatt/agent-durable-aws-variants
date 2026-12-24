import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  LocalRealtimeVoiceController,
  assertVoiceMutationBlocked,
  isBackchannelUtterance,
  isFillerUtterance,
} from "../src/index.ts";

describe("Local realtime voice controller (walkie-talkie PTT, barge-in, interrupt, spoken-authority guard)", () => {
  it("filters filler words and backchannels", () => {
    assert.equal(isFillerUtterance("um, uh"), true);
    assert.equal(isFillerUtterance("Thank you."), true);
    assert.equal(isFillerUtterance("run maestro check"), false);
    assert.equal(isBackchannelUtterance("uh-huh"), true);
    assert.equal(isBackchannelUtterance("got it"), true);
    assert.equal(isBackchannelUtterance("stop and switch branch"), false);
  });

  it("ignores backchannels during playback and executes 2-stage duck+flush barge-in on real speech", () => {
    const events: string[] = [];
    const controller = new LocalRealtimeVoiceController({
      preset: "conversational",
      callbacks: {
        duck: (gain, rampMs) => events.push(`duck:${gain}:${rampMs}`),
        flush: () => events.push("flush"),
        cancelServerResponse: (id) => events.push(`cancel:${id}`),
        onStateChange: (s) => events.push(`state:${s}`),
      },
    });

    controller.assistantAudioStart("resp-1");
    const ignored = controller.onUserTranscript("got it", true);
    assert.equal(ignored.accepted, false);
    assert.equal(ignored.reason, "backchannel_ignored");
    assert.equal(ignored.bargeInTriggered, false);
    assert.equal(controller.snapshot().state, "speaking");

    const barge = controller.onUserTranscript("hold on check tests", true);
    assert.equal(barge.accepted, true);
    assert.equal(barge.bargeInTriggered, true);
    assert.equal(barge.authority, "spoken_untrusted");
    assert.equal(barge.state, "interrupted");
    assert.ok(events.includes("duck:0.2:80"));
    assert.ok(events.includes("flush"));
    assert.ok(events.includes("cancel:resp-1"));
  });

  it("supports walkie-talkie PTT interrupt and respects no-interrupt preset", () => {
    const cancelled: string[] = [];
    const controller = new LocalRealtimeVoiceController({
      preset: "no-interrupt",
      callbacks: {
        cancelServerResponse: (id) => cancelled.push(id),
      },
    });

    controller.assistantAudioStart("resp-2");
    const blocked = controller.onUserTranscript("please stop right now", true);
    assert.equal(blocked.accepted, false);
    assert.equal(blocked.reason, "non_interruptible_speaking");

    // Explicit PTT button press still interrupts immediately.
    const nextState = controller.pttDown();
    assert.equal(nextState, "listening_ptt");
    assert.deepEqual(cancelled, ["resp-2"]);
    assert.equal(controller.pttUp(), "idle");
  });

  it("blocks mutating actions initiated solely from spoken_untrusted authority", () => {
    assert.throws(
      () => assertVoiceMutationBlocked("spoken_untrusted", "deploy.prod"),
      /spoken_authority_blocked:deploy\.prod/,
    );
    assert.doesNotThrow(() => assertVoiceMutationBlocked("explicit_approved", "deploy.prod"));
  });
});
