// Transport-agnostic local realtime voice controller with walkie-talkie PTT,
// 2-stage duck/flush barge-in, backchannel/filler filters, and spoken-authority guard.

export type VoiceTurnTakingPreset = "conversational" | "patient" | "no-interrupt";

export interface VoiceTurnTakingConfig {
  readonly vadSilenceMs: number;
  readonly endpointWaitMs: number;
  readonly bargeInMinWords: number;
  readonly backchannelAllowlist: readonly string[];
  readonly interruptible: boolean;
}

export const DEFAULT_BACKCHANNEL_ALLOWLIST: readonly string[] = [
  "yeah",
  "yep",
  "uh-huh",
  "mm-hm",
  "mhm",
  "ok",
  "okay",
  "right",
  "got it",
];

export const VOICE_TURN_TAKING_PRESETS: Record<VoiceTurnTakingPreset, VoiceTurnTakingConfig> = {
  conversational: {
    vadSilenceMs: 200,
    endpointWaitMs: 700,
    bargeInMinWords: 2,
    backchannelAllowlist: DEFAULT_BACKCHANNEL_ALLOWLIST,
    interruptible: true,
  },
  patient: {
    vadSilenceMs: 350,
    endpointWaitMs: 1400,
    bargeInMinWords: 3,
    backchannelAllowlist: DEFAULT_BACKCHANNEL_ALLOWLIST,
    interruptible: true,
  },
  "no-interrupt": {
    vadSilenceMs: 300,
    endpointWaitMs: 900,
    bargeInMinWords: 99,
    backchannelAllowlist: DEFAULT_BACKCHANNEL_ALLOWLIST,
    interruptible: false,
  },
};

const FILLER_WORDS = new Set([
  "um", "umm", "uh", "uhh", "uhm", "erm", "er", "ah", "oh", "eh", "hm", "hmm",
  "mm", "mhm", "huh", "uh-huh", "wait", "so", "and", "like", "okay", "ok",
  "you", "bye", "thank", "thanks",
]);

function normalizeWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z' -]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

export function isFillerUtterance(text: string): boolean {
  const words = normalizeWords(text);
  if (words.length === 0) return true;
  if (words.length > 2) return false;
  return words.every((w) => FILLER_WORDS.has(w));
}

export function isBackchannelUtterance(
  text: string,
  allowlist: readonly string[] = DEFAULT_BACKCHANNEL_ALLOWLIST,
): boolean {
  const normalized = normalizeWords(text).join(" ");
  if (!normalized) return false;
  return allowlist.some((item) => normalizeWords(item).join(" ") === normalized);
}

export type VoiceAuthority = "spoken_untrusted" | "explicit_approved";

/**
 * Enforces spoken-turns-carry-no-authority (ADR 0001):
 * Spoken voice turns may interrupt playback, steer, or draft/groom,
 * but never authorize mutating deploy, merge, or runtime actions.
 */
export function assertVoiceMutationBlocked(authority: VoiceAuthority, action: string): void {
  if (authority === "spoken_untrusted") {
    throw new Error(`spoken_authority_blocked:${action}`);
  }
}

export type VoiceSessionState =
  | "idle"
  | "listening_ptt"
  | "speaking"
  | "ducked_barge_in"
  | "interrupted";

export interface LocalVoiceCallbacks {
  duck?: (gain: number, rampMs: number) => void;
  flush?: () => void;
  cancelServerResponse?: (responseId: string) => void;
  onStateChange?: (state: VoiceSessionState) => void;
}

export interface VoiceTranscriptOutcome {
  readonly accepted: boolean;
  readonly reason: "empty_or_filler" | "backchannel_ignored" | "barge_in_interrupted" | "utterance_accepted" | "non_interruptible_speaking";
  readonly state: VoiceSessionState;
  readonly bargeInTriggered: boolean;
  readonly authority: "spoken_untrusted";
}

export class LocalRealtimeVoiceController {
  private state: VoiceSessionState = "idle";
  private preset: VoiceTurnTakingPreset;
  private activeResponseId: string | undefined;
  private lastTranscript = "";
  private bargeInCount = 0;
  private interruptCount = 0;
  private readonly callbacks: LocalVoiceCallbacks;

  constructor(options?: {
    preset?: VoiceTurnTakingPreset;
    callbacks?: LocalVoiceCallbacks;
  }) {
    this.preset = options?.preset ?? "conversational";
    this.callbacks = options?.callbacks ?? {};
  }

  private transition(next: VoiceSessionState): void {
    this.state = next;
    this.callbacks.onStateChange?.(next);
  }

  setPreset(preset: VoiceTurnTakingPreset): VoiceTurnTakingConfig {
    this.preset = preset;
    return VOICE_TURN_TAKING_PRESETS[this.preset];
  }

  pttDown(): VoiceSessionState {
    if (this.state === "speaking" || this.state === "ducked_barge_in") {
      this.interrupt();
    }
    this.transition("listening_ptt");
    return this.state;
  }

  pttUp(): VoiceSessionState {
    if (this.state === "listening_ptt") {
      this.transition("idle");
    }
    return this.state;
  }

  assistantAudioStart(responseId: string): VoiceSessionState {
    this.activeResponseId = responseId;
    this.transition("speaking");
    return this.state;
  }

  assistantAudioEnd(): VoiceSessionState {
    this.activeResponseId = undefined;
    if (this.state === "speaking" || this.state === "ducked_barge_in") {
      this.transition("idle");
    }
    return this.state;
  }

  interrupt(): { interrupted: boolean; cancelledResponseId?: string; state: VoiceSessionState } {
    const responseId = this.activeResponseId;
    this.callbacks.duck?.(0, 20);
    this.callbacks.flush?.();
    if (responseId) {
      this.callbacks.cancelServerResponse?.(responseId);
    }
    this.activeResponseId = undefined;
    this.interruptCount += 1;
    this.transition("interrupted");
    return { interrupted: true, cancelledResponseId: responseId, state: this.state };
  }

  onUserTranscript(text: string, isFinal: boolean): VoiceTranscriptOutcome {
    const config = VOICE_TURN_TAKING_PRESETS[this.preset];
    if (isFillerUtterance(text)) {
      return {
        accepted: false,
        reason: "empty_or_filler",
        state: this.state,
        bargeInTriggered: false,
        authority: "spoken_untrusted",
      };
    }

    if (isBackchannelUtterance(text, config.backchannelAllowlist)) {
      if (this.state === "speaking" || this.state === "ducked_barge_in") {
        return {
          accepted: false,
          reason: "backchannel_ignored",
          state: this.state,
          bargeInTriggered: false,
          authority: "spoken_untrusted",
        };
      }
    }

    const words = normalizeWords(text);
    if (this.state === "speaking" || this.state === "ducked_barge_in") {
      if (!config.interruptible) {
        return {
          accepted: false,
          reason: "non_interruptible_speaking",
          state: this.state,
          bargeInTriggered: false,
          authority: "spoken_untrusted",
        };
      }
      if (words.length >= config.bargeInMinWords) {
        // Stage 1: reversible duck, Stage 2: flush queued audio and cancel server response.
        this.transition("ducked_barge_in");
        this.callbacks.duck?.(0.2, 80);
        const responseId = this.activeResponseId;
        this.callbacks.flush?.();
        if (responseId) {
          this.callbacks.cancelServerResponse?.(responseId);
        }
        this.activeResponseId = undefined;
        this.bargeInCount += 1;
        this.lastTranscript = text.trim();
        this.transition("interrupted");
        return {
          accepted: true,
          reason: "barge_in_interrupted",
          state: this.state,
          bargeInTriggered: true,
          authority: "spoken_untrusted",
        };
      }
      return {
        accepted: false,
        reason: "backchannel_ignored",
        state: this.state,
        bargeInTriggered: false,
        authority: "spoken_untrusted",
      };
    }

    if (isFinal) {
      this.lastTranscript = text.trim();
    }
    return {
      accepted: true,
      reason: "utterance_accepted",
      state: this.state,
      bargeInTriggered: false,
      authority: "spoken_untrusted",
    };
  }

  snapshot() {
    return {
      state: this.state,
      preset: this.preset,
      activeResponseId: this.activeResponseId,
      lastTranscript: this.lastTranscript,
      bargeInCount: this.bargeInCount,
      interruptCount: this.interruptCount,
      config: VOICE_TURN_TAKING_PRESETS[this.preset],
    };
  }
}
