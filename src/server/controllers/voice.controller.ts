import { z } from "zod";
import {
  AI_MODEL_ID_HELP,
  AI_RUNTIME_HARNESS_VALUES,
  normalizeAiModelId,
  type AiModelId,
} from "~/shared/ai-runtime-defaults";
import {
  emptyVoiceCommandAliases,
  normalizeVoiceCommandAliases,
  type VoiceCommandAliases,
} from "~/shared/voice-command-aliases";
import { HTTP_INTERNAL_SERVER_ERROR } from "~/shared/http-status";
import type { VoiceInferenceRequest } from "~/shared/voice-inference";
import { inferVoiceCommandWithLlm } from "../services/voice-inference";
import { json, jsonError, parseJsonBody } from "./_helpers";

const MAX_TRANSCRIPT_LENGTH = 2_000;
const MAX_VOICE_PROJECTS = 500;
const MAX_VOICE_SCRIPTS = 100;

const aiModelBody = z.union([z.string(), z.null()]).transform((value, ctx): AiModelId | null => {
  const normalized = normalizeAiModelId(value);
  if (normalized || value === null || (typeof value === "string" && value.trim() === "")) {
    return normalized;
  }
  ctx.addIssue({ code: "custom", message: AI_MODEL_ID_HELP });
  return z.NEVER;
});

const voiceCommandAliasesBody = z.unknown().transform((value, ctx): VoiceCommandAliases => {
  try {
    return value === undefined ? emptyVoiceCommandAliases() : normalizeVoiceCommandAliases(value);
  } catch (error) {
    ctx.addIssue({
      code: "custom",
      message: error instanceof Error ? error.message : "invalid aliases",
    });
    return z.NEVER;
  }
});

const voiceEntity = z.object({
  id: z.string().trim().min(1).max(256),
  name: z.string().trim().min(1).max(256),
});

const inferBody = z.object({
  transcript: z.string().max(MAX_TRANSCRIPT_LENGTH),
  activeProjectId: z.string().trim().min(1).max(256).nullable(),
  projects: z.array(voiceEntity).max(MAX_VOICE_PROJECTS),
  scripts: z.array(voiceEntity).max(MAX_VOICE_SCRIPTS),
  aliases: voiceCommandAliasesBody.default(emptyVoiceCommandAliases()),
  allowFreeformTask: z.boolean(),
  harness: z.enum(AI_RUNTIME_HARNESS_VALUES),
  model: aiModelBody.default(null),
});

export async function infer(request: Request): Promise<Response> {
  const parsed = await parseJsonBody(request, inferBody);
  if (!parsed.ok) return parsed.response;

  try {
    const body = parsed.data satisfies VoiceInferenceRequest;
    const command = await inferVoiceCommandWithLlm(body);
    return json({ command });
  } catch (error) {
    const message = error instanceof Error ? error.message : "voice inference failed";
    return jsonError(HTTP_INTERNAL_SERVER_ERROR, `Voice inference failed: ${message}`);
  }
}
