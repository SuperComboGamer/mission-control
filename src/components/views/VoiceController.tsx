// App-wide voice control. Mounted once at the root. Hold the push-to-talk key
// to record; on release the clip is transcribed locally (whisper) and routed
// through a keyword heuristic to a Mission Control command — switch project, run
// the project, or start an agent on a spoken task. No LLM in the hot path.

import { useEffect, useRef, useState } from "react";
import { useRouter, useRouterState } from "@tanstack/react-router";
import { toast } from "sonner";
import { api } from "~/lib/api";
import { getElectron, isElectron } from "~/lib/electron";
import { useProjects, useSettings } from "~/queries";
import { parseCustomScripts } from "~/shared/domain";
import { parseVoiceCommand, type VoiceProject } from "~/lib/voice-intent";
import { usePushToTalk } from "~/lib/use-push-to-talk";
import { startRecording, type VoiceRecording } from "~/lib/voice-capture";
import { playVoiceCue } from "~/lib/voice-sound";
import {
  emptyVoiceCommandAliases,
  type VoiceCommandAliases,
} from "~/shared/voice-command-aliases";
import { VOICE_PTT_START_EVENT, VOICE_PTT_STOP_EVENT, VOICE_PTT_CANCEL_EVENT } from "~/lib/voice-events";
import { activeVoiceProjectId, dispatchVoiceCommand } from "~/lib/voice-command-dispatch";
import { isSessionTerminalXtermFocused } from "~/lib/terminal-pane-helpers";
import { RecordingIndicator, type VoiceStatus } from "./RecordingIndicator";
import { VoiceDisambiguation } from "./VoiceDisambiguation";

const WHISPER_UNAVAILABLE_MESSAGE =
  "Voice control is missing its bundled Whisper resources. Reinstall or update Mission Control.";

// Prime whisper toward the user's project names + command vocabulary so it
// transcribes "OwlTales" instead of "owl tails". whisper caps the prompt
// context, so keep it short — names first (most valuable), then command shape.
function buildBiasPrompt(
  projects: VoiceProject[] | undefined,
  aliases: VoiceCommandAliases | undefined,
): string {
  const names = (projects ?? [])
    .map((p) => p.name)
    .filter(Boolean)
    .slice(0, 40);
  const customPhrases = Object.values(aliases ?? {})
    .flat()
    .filter(Boolean)
    .slice(0, 30);
  const namePart = names.length ? `Project names: ${names.join(", ")}.` : "";
  const aliasPart = customPhrases.length ? `Custom command phrases: ${customPhrases.join(", ")}.` : "";
  return `${namePart} ${aliasPart} Agents: claude, codex, cursor, opencode. Commands: open a project, run the project, ship it, open the diff, start a claude or codex agent to do a task.`.trim();
}

export function VoiceController() {
  const router = useRouter();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const { data: projects } = useProjects();
  const { data: settings } = useSettings();
  const voiceCommandAliases = settings?.voiceCommandAliases ?? emptyVoiceCommandAliases();

  const [status, setStatus] = useState<VoiceStatus>("idle");
  const available = useRef(false);
  const recorderRef = useRef<VoiceRecording | null>(null);
  const startingRef = useRef<Promise<VoiceRecording> | null>(null);
  // Bumped on every begin/abort so a stale in-flight transcription can't clobber
  // the status or fire a command for a session the user already moved past.
  const sessionGen = useRef(0);
  const [disambiguation, setDisambiguation] = useState<{
    query: string;
    candidates: VoiceProject[];
  } | null>(null);

  // Latest values for the stable push-to-talk callbacks.
  const ctx = useRef({ projects, pathname, voiceCommandAliases, settings });
  ctx.current = { projects, pathname, voiceCommandAliases, settings };

  // Experimental: gated behind Settings → Experimental → Voice control.
  const enabled = isElectron() && (settings?.voiceControlEnabled ?? false);

  useEffect(() => {
    if (!enabled) return;
    const electron = getElectron();
    if (!electron) return;
    let cancelled = false;
    void electron.voice
      .available()
      .then((ok) => {
        if (cancelled) return;
        available.current = ok;
        // Warm the model so the first real command isn't slowed by model load.
        if (ok) void electron.voice.prewarm();
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [enabled]);

  const goToProject = (projectId: string, projectName: string) => {
    void router.navigate({ to: "/projects/$id", params: { id: projectId } });
    toast.success(`Switched to ${projectName}`);
  };

  const dispatchCommand = (
    command: ReturnType<typeof parseVoiceCommand>,
    text: string,
    sessionInputFocused: boolean,
  ) => {
    dispatchVoiceCommand(command, {
      pathname: ctx.current.pathname,
      transcript: text,
      sessionInputFocused,
      onSwitchProject: goToProject,
      onDisambiguate: (query, candidates) => setDisambiguation({ query, candidates }),
    });
  };

  const runCommand = async (text: string) => {
    const projects = ctx.current.projects ?? [];
    const current = projects.find((p) => p.id === activeVoiceProjectId(ctx.current.pathname));
    const scripts = parseCustomScripts(current?.customScripts ?? null).map((s) => ({
      id: s.id,
      name: s.name,
    }));
    const sessionInputFocused = isSessionTerminalXtermFocused();
    if (ctx.current.settings?.voiceCommandInferenceMode === "llm") {
      const result = await api.inferVoiceCommand({
        transcript: text,
        activeProjectId: activeVoiceProjectId(ctx.current.pathname),
        projects: projects.map((project) => ({ id: project.id, name: project.name })),
        scripts,
        aliases: ctx.current.voiceCommandAliases,
        allowFreeformTask: !sessionInputFocused,
        harness: ctx.current.settings.voiceInferenceAgent,
        model: ctx.current.settings.voiceInferenceModel,
      });
      dispatchCommand(result.command, text, sessionInputFocused);
      return;
    }
    const command = parseVoiceCommand(text, projects, scripts, ctx.current.voiceCommandAliases, {
      allowFreeformTask: !sessionInputFocused,
    });
    dispatchCommand(command, text, sessionInputFocused);
  };

  const begin = async () => {
    const electron = getElectron();
    sessionGen.current += 1;
    const gen = sessionGen.current;
    setDisambiguation(null);
    if (!available.current) {
      toast.error(WHISPER_UNAVAILABLE_MESSAGE);
      void electron?.voice.available().then((ok) => (available.current = ok));
      return;
    }
    setStatus("recording");
    try {
      const starting = startRecording();
      startingRef.current = starting;
      recorderRef.current = await starting;
      if (gen === sessionGen.current) playVoiceCue("start");
    } catch {
      startingRef.current = null;
      setStatus("idle");
      toast.error("Couldn't access the microphone.");
    }
  };

  const finish = async () => {
    const gen = sessionGen.current;
    const live = () => gen === sessionGen.current;
    // If the key was released before capture finished starting, wait for it.
    if (!recorderRef.current && startingRef.current) {
      recorderRef.current = await startingRef.current.catch(() => null);
    }
    const recorder = recorderRef.current;
    recorderRef.current = null;
    startingRef.current = null;
    if (!recorder) {
      if (live()) setStatus("idle");
      return;
    }
    if (live()) setStatus("transcribing");
    try {
      const wav = await recorder.stop();
      if (!live()) return;
      playVoiceCue("end");
      const electron = getElectron();
      const result = await electron?.voice.transcribe(
        wav,
        buildBiasPrompt(ctx.current.projects, ctx.current.voiceCommandAliases),
      );
      // A newer push-to-talk started while we were transcribing — drop this one.
      if (!live()) return;
      if (!result) {
        setStatus("idle");
        return;
      }
      if (!result.ok) {
        setStatus("idle");
        toast.error(
          result.code === "unavailable"
            ? WHISPER_UNAVAILABLE_MESSAGE
            : `Transcription failed: ${result.error}`,
        );
        return;
      }
      await runCommand(result.text);
      if (live()) setStatus("idle");
    } catch (err) {
      if (live()) setStatus("idle");
      toast.error(err instanceof Error ? err.message : "Voice command failed.");
    }
  };

  const abort = () => {
    sessionGen.current += 1;
    if (recorderRef.current) {
      recorderRef.current.cancel();
    } else if (startingRef.current) {
      // Start hadn't resolved yet — tear down the recorder once it does so the
      // mic stream doesn't leak (e.g. window blur mid-hold).
      void startingRef.current.then((r) => r.cancel()).catch(() => undefined);
    }
    recorderRef.current = null;
    startingRef.current = null;
    setStatus("idle");
  };

  usePushToTalk(
    { onStart: () => void begin(), onStop: () => void finish(), onCancel: abort },
    { enabled },
  );

  // The header mic button drives the exact same flow as the keybinding, but via
  // pointer hold instead of keydown — it dispatches PTT events that map here.
  const controls = useRef({ begin, finish, abort });
  controls.current = { begin, finish, abort };
  useEffect(() => {
    if (!enabled) return;
    const onStart = () => void controls.current.begin();
    const onStop = () => void controls.current.finish();
    const onCancel = () => controls.current.abort();
    window.addEventListener(VOICE_PTT_START_EVENT, onStart);
    window.addEventListener(VOICE_PTT_STOP_EVENT, onStop);
    window.addEventListener(VOICE_PTT_CANCEL_EVENT, onCancel);
    return () => {
      window.removeEventListener(VOICE_PTT_START_EVENT, onStart);
      window.removeEventListener(VOICE_PTT_STOP_EVENT, onStop);
      window.removeEventListener(VOICE_PTT_CANCEL_EVENT, onCancel);
    };
  }, [enabled]);

  return (
    <>
      <RecordingIndicator status={status} />
      {disambiguation && (
        <VoiceDisambiguation
          query={disambiguation.query}
          candidates={disambiguation.candidates}
          onSelect={(p) => {
            setDisambiguation(null);
            goToProject(p.id, p.name);
          }}
          onCancel={() => setDisambiguation(null)}
        />
      )}
    </>
  );
}
