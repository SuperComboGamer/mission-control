import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { emptyVoiceCommandAliases } from "~/shared/voice-command-aliases";
import {
  buildVoiceInferenceInvocation,
  buildVoiceInferencePrompt,
  buildVoiceMcpServerSource,
  normalizeVoiceInferenceCommand,
} from "../voice-inference";
import type { VoiceInferenceRequest } from "~/shared/voice-inference";

const BASE_REQUEST: VoiceInferenceRequest = {
  transcript: "open mission control",
  activeProjectId: "p1",
  projects: [
    { id: "p1", name: "Mission Control" },
    { id: "p2", name: "Owl Tales" },
  ],
  scripts: [{ id: "s1", name: "Seed database" }],
  aliases: emptyVoiceCommandAliases(),
  allowFreeformTask: true,
  harness: "claude-code",
  model: null,
};

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("buildVoiceInferencePrompt", () => {
  it("requires the voice MCP tool and includes transcript context", () => {
    const prompt = buildVoiceInferencePrompt(BASE_REQUEST);

    expect(prompt).toContain("execute_voice_command");
    expect(prompt).toContain("MUST call");
    expect(prompt).toContain('"open mission control"');
    expect(prompt).toContain("Mission Control (p1)");
    expect(prompt).toContain("Seed database (s1)");
  });
});

describe("buildVoiceMcpServerSource", () => {
  it("declares the execute_voice_command MCP tool", () => {
    const source = buildVoiceMcpServerSource();

    expect(source).toContain("tools/list");
    expect(source).toContain("execute_voice_command");
    expect(source).toContain("MC_VOICE_INFERENCE_RESULT_PATH");
  });
});

describe("normalizeVoiceInferenceCommand", () => {
  it("fills project and script names from invocation context", () => {
    expect(
      normalizeVoiceInferenceCommand({ kind: "switch-project", projectId: "p2" }, BASE_REQUEST),
    ).toEqual({
      kind: "switch-project",
      projectId: "p2",
      projectName: "Owl Tales",
      query: "",
    });

    expect(
      normalizeVoiceInferenceCommand({ kind: "run-script", scriptId: "s1" }, BASE_REQUEST),
    ).toEqual({
      kind: "run-script",
      scriptId: "s1",
      scriptName: "Seed database",
    });
  });

  it("rejects ids outside the invocation context", () => {
    expect(() =>
      normalizeVoiceInferenceCommand({ kind: "switch-project", projectId: "missing" }, BASE_REQUEST),
    ).toThrow(/unknown project/);

    expect(() =>
      normalizeVoiceInferenceCommand({ kind: "run-script", scriptId: "missing" }, BASE_REQUEST),
    ).toThrow(/unknown script/);
  });

  it("validates new-agent prompts and agents", () => {
    expect(
      normalizeVoiceInferenceCommand(
        { kind: "new-agent", prompt: "fix login", agent: "codex" },
        BASE_REQUEST,
      ),
    ).toEqual({ kind: "new-agent", prompt: "fix login", agent: "codex" });

    expect(() =>
      normalizeVoiceInferenceCommand({ kind: "new-agent", prompt: "   " }, BASE_REQUEST),
    ).toThrow(/prompt/);
  });
});

describe("buildVoiceInferenceInvocation", () => {
  it("builds harness-specific one-shot MCP invocations", async () => {
    const paths = await makePaths();
    const prompt = "infer command";

    await expect(
      buildVoiceInferenceInvocation("claude-code", "sonnet", prompt, paths),
    ).resolves.toMatchObject({
      cmd: "claude",
      args: ["-p", prompt, "--model", "sonnet", "--mcp-config", path.join(paths.tempDir, "claude-mcp.json")],
      cwd: paths.tempDir,
    });

    await expect(
      buildVoiceInferenceInvocation("codex", "gpt-5.5", prompt, paths),
    ).resolves.toMatchObject({
      cmd: "codex",
      args: ["exec", "--model", "gpt-5.5", prompt],
      cwd: paths.tempDir,
    });

    await expect(
      buildVoiceInferenceInvocation("cursor-cli", null, prompt, paths),
    ).resolves.toMatchObject({
      cmd: "cursor-agent",
      args: ["-p", "--trust", "--mode", "ask", "--approve-mcps", prompt],
      cwd: paths.tempDir,
    });

    await expect(
      buildVoiceInferenceInvocation("opencode", "openai/gpt-5.5", prompt, paths),
    ).resolves.toMatchObject({
      cmd: "opencode",
      args: ["run", "--model", "openai/gpt-5.5", prompt],
      cwd: paths.tempDir,
      env: { OPENCODE_CONFIG: path.join(paths.tempDir, "opencode.json") },
    });
  });
});

async function makePaths() {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "mc-voice-inference-test-"));
  tempDirs.push(tempDir);
  const paths = {
    tempDir,
    contextPath: path.join(tempDir, "context.json"),
    resultPath: path.join(tempDir, "result.json"),
    serverPath: path.join(tempDir, "voice-mcp-server.mjs"),
  };
  await fs.writeFile(paths.serverPath, buildVoiceMcpServerSource());
  return paths;
}
