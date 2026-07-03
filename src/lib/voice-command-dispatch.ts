import { toast } from "sonner";
import type { VoiceCommand, VoiceProject } from "~/lib/voice-intent";
import {
  dispatchVoicePasteToFocusedSession,
  dispatchVoiceNewAgent,
  dispatchVoiceOpenBrowser,
  dispatchVoiceOpenDiff,
  dispatchVoiceRunProject,
  dispatchVoiceRunScript,
  dispatchVoiceShip,
} from "~/lib/voice-events";

export function activeVoiceProjectId(pathname: string): string | null {
  return /^\/projects\/([^/]+)/.exec(pathname)?.[1] ?? null;
}

export type VoiceCommandDispatchOptions = {
  pathname: string;
  transcript: string;
  sessionInputFocused: boolean;
  onSwitchProject: (projectId: string, projectName: string) => void;
  onDisambiguate: (query: string, candidates: VoiceProject[]) => void;
};

export function dispatchVoiceCommand(
  command: VoiceCommand,
  options: VoiceCommandDispatchOptions,
): void {
  const hasActiveProject = !!activeVoiceProjectId(options.pathname);
  switch (command.kind) {
    case "empty":
      toast.info("Didn't catch that — try again.");
      return;
    case "switch-project":
      options.onSwitchProject(command.projectId, command.projectName);
      return;
    case "switch-ambiguous":
      options.onDisambiguate(command.query, command.candidates);
      return;
    case "switch-no-match":
      toast.error(`No project matching “${command.query}”`);
      return;
    case "run-project":
      if (!hasActiveProject) {
        toast.error("Open a project first to run it.");
        return;
      }
      dispatchVoiceRunProject();
      toast.success("Running the project");
      return;
    case "open-browser":
      if (!hasActiveProject) {
        toast.error("Open a project first.");
        return;
      }
      dispatchVoiceOpenBrowser();
      toast.success("Opening in browser");
      return;
    case "run-script":
      if (!hasActiveProject) {
        toast.error("Open a project first.");
        return;
      }
      dispatchVoiceRunScript(command.scriptId);
      toast.success(`Running “${command.scriptName}”`);
      return;
    case "open-diff":
      if (!hasActiveProject) {
        toast.error("Open a project first.");
        return;
      }
      dispatchVoiceOpenDiff();
      toast.success("Opening changes");
      return;
    case "ship":
      if (!hasActiveProject) {
        toast.error("Open a project first to ship.");
        return;
      }
      dispatchVoiceShip();
      toast.success("Shipping…");
      return;
    case "new-agent":
      if (!hasActiveProject) {
        toast.error("Open a project first to start an agent.");
        return;
      }
      dispatchVoiceNewAgent(command.prompt, command.agent);
      toast.success(
        command.prompt ? `Starting agent: “${command.prompt}”` : "Starting a new agent",
      );
      return;
    case "unrecognized":
      if (options.sessionInputFocused) {
        const transcript = options.transcript.trim();
        if (transcript && dispatchVoicePasteToFocusedSession(transcript)) return;
        toast.info("Focused session isn't ready for voice input yet.");
        return;
      }
      toast.info('Didn\'t catch a command. Try "open <project>" or "create an agent to <task>".');
      return;
  }
}
