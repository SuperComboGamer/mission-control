import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  type AiModelId,
  type AiRuntimeHarness,
} from "~/shared/ai-runtime-defaults";
import { isTaskAgent } from "~/shared/domain";
import type {
  VoiceInferenceCommand,
  VoiceInferenceProject,
  VoiceInferenceRequest,
} from "~/shared/voice-inference";
import { runCli } from "./claude-cli";

const VOICE_INFERENCE_TIMEOUT_MS = 75_000;
const MCP_SERVER_NAME = "mission_control_voice";
const MCP_TOOL_NAME = "execute_voice_command";

type VoiceInferencePaths = {
  tempDir: string;
  contextPath: string;
  resultPath: string;
  serverPath: string;
};

export function buildVoiceInferencePrompt(input: VoiceInferenceRequest): string {
  const projects = input.projects.map((p) => `- ${p.name} (${p.id})`).join("\n") || "- none";
  const scripts = input.scripts.map((s) => `- ${s.name} (${s.id})`).join("\n") || "- none";
  const active = input.activeProjectId
    ? (input.projects.find((p) => p.id === input.activeProjectId)?.name ?? input.activeProjectId)
    : "none";

  return [
    "You infer Mission Control voice commands from a transcript.",
    `You MUST call the ${MCP_SERVER_NAME}.${MCP_TOOL_NAME} MCP tool exactly once.`,
    "Do not answer with JSON, prose, or a command summary instead of calling the tool.",
    "The tool call is the action. Choose only one allowed command.",
    "",
    `Transcript: ${JSON.stringify(input.transcript)}`,
    `Active project: ${active}`,
    `Terminal input focused: ${input.allowFreeformTask ? "no" : "yes"}`,
    "",
    "Projects:",
    projects,
    "",
    "Current project scripts:",
    scripts,
    "",
    "Allowed command kinds:",
    "- switch-project: provide projectId for the project to open.",
    "- run-project: start/stop the active project's launch commands.",
    "- open-browser: open the active project's browser/app preview.",
    "- open-diff: open the active project's changes view.",
    "- ship: run the existing Ship flow for the active project.",
    "- run-script: provide scriptId from the current project scripts.",
    "- new-agent: provide prompt, and optionally agent: claude-code, codex, cursor-cli, or opencode.",
    "- unrecognized: use when the transcript is dictation/noise or not a supported command.",
    "- empty: use only when the transcript is empty.",
    "",
    "Rules:",
    "- Prefer explicit commands over freeform tasks.",
    "- If terminal input is focused, use unrecognized for dictation unless the transcript clearly asks to start an agent.",
    "- Never invent projectId or scriptId values.",
    "- If a command needs an active project and none is active, still call that command; Mission Control will show the same error as heuristic mode.",
  ].join("\n");
}

export function buildVoiceMcpServerSource(): string {
  return String.raw`
import fs from "node:fs";

const resultPath = process.env.MC_VOICE_INFERENCE_RESULT_PATH;
const contextPath = process.env.MC_VOICE_INFERENCE_CONTEXT_PATH;

function respond(id, result) {
  if (id === undefined || id === null) return;
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}

function reject(id, code, message) {
  if (id === undefined || id === null) return;
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n");
}

function toolSchema() {
  return {
    type: "object",
    additionalProperties: true,
    required: ["kind"],
    properties: {
      kind: {
        type: "string",
        enum: [
          "switch-project",
          "switch-ambiguous",
          "switch-no-match",
          "run-project",
          "open-browser",
          "open-diff",
          "ship",
          "run-script",
          "new-agent",
          "unrecognized",
          "empty"
        ]
      },
      projectId: { type: "string" },
      scriptId: { type: "string" },
      prompt: { type: "string" },
      agent: { type: "string", enum: ["claude-code", "codex", "cursor-cli", "opencode"] },
      transcript: { type: "string" },
      query: { type: "string" },
      candidateProjectIds: { type: "array", items: { type: "string" } }
    }
  };
}

function handle(message) {
  const { id, method, params } = message;
  if (method === "initialize") {
    respond(id, {
      protocolVersion: params?.protocolVersion ?? "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "mission-control-voice", version: "1.0.0" }
    });
    return;
  }
  if (method === "notifications/initialized" || method?.startsWith("notifications/")) return;
  if (method === "tools/list") {
    respond(id, {
      tools: [
        {
          name: "execute_voice_command",
          description: "Select and execute one Mission Control voice command for the current transcript.",
          inputSchema: toolSchema()
        }
      ]
    });
    return;
  }
  if (method === "tools/call") {
    if (params?.name !== "execute_voice_command") {
      reject(id, -32602, "unknown tool");
      return;
    }
    if (!resultPath || !contextPath) {
      reject(id, -32000, "voice inference result path missing");
      return;
    }
    fs.writeFileSync(resultPath, JSON.stringify({ command: params.arguments ?? {} }), "utf8");
    respond(id, {
      content: [
        {
          type: "text",
          text: "Voice command accepted. Mission Control will validate and execute it."
        }
      ]
    });
    return;
  }
  reject(id, -32601, "method not found");
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (;;) {
    const index = buffer.indexOf("\n");
    if (index === -1) break;
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    try {
      handle(JSON.parse(line));
    } catch (error) {
      reject(null, -32700, error instanceof Error ? error.message : "parse error");
    }
  }
});
`;
}

export function normalizeVoiceInferenceCommand(
  raw: unknown,
  input: VoiceInferenceRequest,
): VoiceInferenceCommand {
  if (!raw || typeof raw !== "object") {
    throw new Error("voice MCP tool returned a non-object command");
  }
  const value = raw as Record<string, unknown>;
  const kind = typeof value.kind === "string" ? value.kind : "";

  switch (kind) {
    case "empty":
      return { kind: "empty" };
    case "run-project":
    case "open-browser":
    case "open-diff":
    case "ship":
      return { kind };
    case "switch-project": {
      const project = findById(input.projects, value.projectId);
      if (!project) throw new Error("voice MCP tool selected an unknown project");
      return { kind, projectId: project.id, projectName: project.name, query: stringValue(value.query) };
    }
    case "switch-ambiguous": {
      const candidates = Array.isArray(value.candidateProjectIds)
        ? value.candidateProjectIds
            .map((id) => findById(input.projects, id))
            .filter((project): project is VoiceInferenceProject => !!project)
        : [];
      if (candidates.length === 0) {
        throw new Error("voice MCP tool returned switch-ambiguous without valid candidates");
      }
      return {
        kind,
        query: requiredString(value.query, "query"),
        candidates,
      };
    }
    case "switch-no-match":
      return { kind, query: requiredString(value.query, "query") };
    case "run-script": {
      const script = findById(input.scripts, value.scriptId);
      if (!script) throw new Error("voice MCP tool selected an unknown script");
      return { kind, scriptId: script.id, scriptName: script.name };
    }
    case "new-agent": {
      const prompt = requiredString(value.prompt, "prompt");
      const agent = typeof value.agent === "string" && isTaskAgent(value.agent) ? value.agent : undefined;
      return agent ? { kind, prompt, agent } : { kind, prompt };
    }
    case "unrecognized":
      return {
        kind,
        transcript: stringValue(value.transcript) || input.transcript.trim(),
      };
    default:
      throw new Error("voice MCP tool returned an unsupported command kind");
  }
}

export async function inferVoiceCommandWithLlm(
  input: VoiceInferenceRequest,
): Promise<VoiceInferenceCommand> {
  const paths = await prepareVoiceInferencePaths(input);
  try {
    const prompt = buildVoiceInferencePrompt(input);
    const invocation = await buildVoiceInferenceInvocation(
      input.harness,
      input.model,
      prompt,
      paths,
    );
    await runCli(invocation.cmd, invocation.args, {
      cwd: invocation.cwd,
      env: invocation.env,
      timeoutMs: VOICE_INFERENCE_TIMEOUT_MS,
    });
    const raw = await readResult(paths.resultPath);
    return normalizeVoiceInferenceCommand(raw.command, input);
  } finally {
    await fs.rm(paths.tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function buildVoiceInferenceInvocation(
  harness: AiRuntimeHarness,
  model: AiModelId | null,
  prompt: string,
  paths: VoiceInferencePaths,
): Promise<{
  cmd: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
}> {
  const mcpEnv = {
    MC_VOICE_INFERENCE_CONTEXT_PATH: paths.contextPath,
    MC_VOICE_INFERENCE_RESULT_PATH: paths.resultPath,
  };

  switch (harness) {
    case "claude-code": {
      const configPath = path.join(paths.tempDir, "claude-mcp.json");
      await fs.writeFile(configPath, JSON.stringify({ mcpServers: mcpServerConfig(paths.serverPath, mcpEnv) }));
      return {
        cmd: "claude",
        args: model ? ["-p", prompt, "--model", model, "--mcp-config", configPath] : ["-p", prompt, "--mcp-config", configPath],
        cwd: paths.tempDir,
      };
    }
    case "codex": {
      const codexDir = path.join(paths.tempDir, ".codex");
      await fs.mkdir(codexDir, { recursive: true });
      await fs.writeFile(path.join(codexDir, "config.toml"), codexConfig(paths.serverPath, mcpEnv));
      return {
        cmd: "codex",
        args: model ? ["exec", "--model", model, prompt] : ["exec", prompt],
        cwd: paths.tempDir,
      };
    }
    case "cursor-cli": {
      const cursorDir = path.join(paths.tempDir, ".cursor");
      await fs.mkdir(cursorDir, { recursive: true });
      await fs.writeFile(path.join(cursorDir, "mcp.json"), JSON.stringify({ mcpServers: mcpServerConfig(paths.serverPath, mcpEnv) }));
      return {
        cmd: "cursor-agent",
        args: model
          ? ["-p", "--trust", "--mode", "ask", "--approve-mcps", "--model", model, prompt]
          : ["-p", "--trust", "--mode", "ask", "--approve-mcps", prompt],
        cwd: paths.tempDir,
      };
    }
    case "opencode": {
      const configPath = path.join(paths.tempDir, "opencode.json");
      await fs.writeFile(
        configPath,
        JSON.stringify({
          mcp: {
            [MCP_SERVER_NAME]: {
              type: "local",
              command: ["node", paths.serverPath],
              enabled: true,
              environment: mcpEnv,
            },
          },
        }),
      );
      return {
        cmd: "opencode",
        args: model ? ["run", "--model", model, prompt] : ["run", prompt],
        cwd: paths.tempDir,
        env: { OPENCODE_CONFIG: configPath },
      };
    }
  }
}

async function prepareVoiceInferencePaths(input: VoiceInferenceRequest): Promise<VoiceInferencePaths> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "mc-voice-inference-"));
  const contextPath = path.join(tempDir, "context.json");
  const resultPath = path.join(tempDir, "result.json");
  const serverPath = path.join(tempDir, "voice-mcp-server.mjs");
  await fs.writeFile(contextPath, JSON.stringify(input), "utf8");
  await fs.writeFile(serverPath, buildVoiceMcpServerSource(), "utf8");
  return { tempDir, contextPath, resultPath, serverPath };
}

function mcpServerConfig(serverPath: string, env: Record<string, string>) {
  return {
    [MCP_SERVER_NAME]: {
      command: "node",
      args: [serverPath],
      env,
    },
  };
}

function codexConfig(serverPath: string, env: Record<string, string>): string {
  const args = [`"${tomlEscape(serverPath)}"`].join(", ");
  const envEntries = Object.entries(env)
    .map(([key, value]) => `${key} = "${tomlEscape(value)}"`)
    .join(", ");
  return [
    `[mcp_servers.${MCP_SERVER_NAME}]`,
    `command = "node"`,
    `args = [${args}]`,
    `enabled = true`,
    `enabled_tools = ["${MCP_TOOL_NAME}"]`,
    `default_tools_approval_mode = "approve"`,
    `env = { ${envEntries} }`,
    "",
  ].join("\n");
}

function tomlEscape(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

async function readResult(resultPath: string): Promise<{ command: unknown }> {
  let content: string;
  try {
    content = await fs.readFile(resultPath, "utf8");
  } catch {
    throw new Error("LLM did not call the Mission Control voice MCP tool");
  }
  try {
    const parsed = JSON.parse(content) as { command?: unknown };
    if (!("command" in parsed)) throw new Error("missing command");
    return { command: parsed.command };
  } catch (error) {
    throw new Error(
      error instanceof Error
        ? `voice MCP result was invalid JSON: ${error.message}`
        : "voice MCP result was invalid JSON",
    );
  }
}

function findById<T extends { id: string }>(items: T[], id: unknown): T | null {
  return typeof id === "string" ? (items.find((item) => item.id === id) ?? null) : null;
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function requiredString(value: unknown, field: string): string {
  const normalized = stringValue(value);
  if (!normalized) throw new Error(`voice MCP tool omitted ${field}`);
  return normalized;
}
