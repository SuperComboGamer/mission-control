import type { AiModelId, AiRuntimeHarness } from "./ai-runtime-defaults";
import type { TaskAgent } from "./domain";
import type { VoiceCommandAliases } from "./voice-command-aliases";

export const VOICE_COMMAND_INFERENCE_MODES = ["heuristic", "llm"] as const;
export type VoiceCommandInferenceMode = (typeof VOICE_COMMAND_INFERENCE_MODES)[number];

export function isVoiceCommandInferenceMode(
  value: unknown,
): value is VoiceCommandInferenceMode {
  return (
    typeof value === "string" &&
    VOICE_COMMAND_INFERENCE_MODES.includes(value as VoiceCommandInferenceMode)
  );
}

export type VoiceInferenceProject = {
  id: string;
  name: string;
};

export type VoiceInferenceScript = {
  id: string;
  name: string;
};

export type VoiceInferenceRequest = {
  transcript: string;
  activeProjectId: string | null;
  projects: VoiceInferenceProject[];
  scripts: VoiceInferenceScript[];
  aliases: VoiceCommandAliases;
  allowFreeformTask: boolean;
  harness: AiRuntimeHarness;
  model: AiModelId | null;
};

export type VoiceInferenceCommand =
  | { kind: "switch-project"; projectId: string; projectName: string; query: string }
  | { kind: "switch-ambiguous"; query: string; candidates: VoiceInferenceProject[] }
  | { kind: "switch-no-match"; query: string }
  | { kind: "run-project" }
  | { kind: "open-browser" }
  | { kind: "open-diff" }
  | { kind: "ship" }
  | { kind: "run-script"; scriptId: string; scriptName: string }
  | { kind: "new-agent"; prompt: string; agent?: TaskAgent }
  | { kind: "unrecognized"; transcript: string }
  | { kind: "empty" };

export type VoiceInferenceResponse = {
  command: VoiceInferenceCommand;
};
