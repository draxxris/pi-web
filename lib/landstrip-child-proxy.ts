// Proxies chat commands, agent state reads, lease renewals, and live SSE events
// for pi-landstrip child sessions (`sessions/pi-landstrip/<parent>/<task>/*.jsonl`)
// through the parent session's live pi-landstrip runtime. Never spawns a second
// in-process AgentSession wrapper on a pi-landstrip child JSONL file.

import type { AgentEventStreamSession } from "./agent-event-stream";
import type { AgentEventLike } from "./agent-event-wire";
import {
  onLandstripRuntimeAttached,
  type LandstripTaskInfo,
  type PiLandstripRuntimeHandle,
} from "./landstrip-runtime-host";
import {
  findLandstripSessionLocation,
  isExternalLandstripTaskActive,
  parseLandstripSessionPath,
} from "./landstrip-subagents";
import { getRpcSession, startRpcSession, type AgentSessionWrapper } from "./rpc-manager";
import { invalidateSessionManagerCache, openSessionManager, resolveSessionPath } from "./session-reader";

export interface LandstripChildLocation {
  parentSessionId: string;
  taskId: string;
  sessionFile: string;
}

interface ResolvedLiveParent {
  parentSession: AgentSessionWrapper | undefined;
  runtime: PiLandstripRuntimeHandle | null;
  task: LandstripTaskInfo | undefined;
  active: boolean;
}

function isTaskActive(task: LandstripTaskInfo | undefined): boolean {
  return Boolean(task && (task.state === "queued" || task.state === "running"));
}

function findLiveParent(parentSessionId: string, taskId: string): ResolvedLiveParent {
  const parentSession = getRpcSession(parentSessionId);
  const runtime = parentSession?.isAlive() ? (parentSession.getLandstripRuntime?.() ?? null) : null;
  const task = runtime?.listTasks?.().find((entry) => entry.id === taskId && entry.kind !== "command");
  return {
    parentSession: parentSession?.isAlive() ? parentSession : undefined,
    runtime,
    task,
    active: isTaskActive(task),
  };
}

export function landstripLocationFromPath(filePath: string): LandstripChildLocation | null {
  const parsed = parseLandstripSessionPath(filePath);
  if (!parsed) return null;
  return { ...parsed, sessionFile: filePath };
}

/**
 * Status reply for `GET /api/agent/[id]` when `id` is a pi-landstrip child
 * session, or null when `id` is not a pi-landstrip child session.
 */
export async function getLandstripChildAgentStatus(
  sessionId: string,
  includeSystemPrompt: boolean,
): Promise<{ running: boolean; state?: Record<string, unknown> } | null> {
  const location = await findLandstripSessionLocation(sessionId);
  if (!location) return null;

  const live = findLiveParent(location.parentSessionId, location.taskId);
  if (live.active && live.runtime) {
    const rawState = (await live.runtime.getTaskState?.(location.taskId).catch(() => undefined)) ?? {};
    const state: Record<string, unknown> = {
      ...rawState,
      isStreaming: true,
      sessionId,
      sessionFile: location.sessionFile,
    };
    if (!includeSystemPrompt) delete state.systemPrompt;
    return { running: true, state };
  }

  // If the parent is not hosted in this process (for example, a CLI `pi` run),
  // check whether an external pi-landstrip worker is currently active.
  if (!live.parentSession) {
    const parentFilePath = await resolveSessionPath(location.parentSessionId);
    const activeExternally = await isExternalLandstripTaskActive({
      parentSessionId: location.parentSessionId,
      taskId: location.taskId,
      childSessionFile: location.sessionFile,
      parentSessionFile: parentFilePath ?? undefined,
    });
    if (activeExternally) {
      return {
        running: true,
        state: {
          isStreaming: true,
          sessionId,
          sessionFile: location.sessionFile,
        },
      };
    }
  }

  return { running: false };
}

/**
 * Lease reply for `POST /api/agent/[id]/lease` when `id` is a pi-landstrip
 * child session, or null when `id` is not a pi-landstrip child session.
 */
export async function renewLandstripChildLease(sessionId: string): Promise<{
  success: true;
  running: boolean;
  awaitingInput: boolean;
  subagentsActive: boolean;
} | null> {
  const location = await findLandstripSessionLocation(sessionId);
  if (!location) return null;

  const live = findLiveParent(location.parentSessionId, location.taskId);
  if (live.parentSession && typeof live.parentSession.renewIdleTimer === "function") {
    live.parentSession.renewIdleTimer();
  }

  let running = live.active;
  if (!live.parentSession) {
    const parentFilePath = await resolveSessionPath(location.parentSessionId);
    running = await isExternalLandstripTaskActive({
      parentSessionId: location.parentSessionId,
      taskId: location.taskId,
      childSessionFile: location.sessionFile,
      parentSessionFile: parentFilePath ?? undefined,
    });
  }

  return {
    success: true,
    running,
    awaitingInput: false,
    subagentsActive: false,
  };
}

/**
 * Lightweight AgentEventStreamSession backed by the parent session's
 * pi-landstrip runtime rather than an in-process AgentSession wrapper.
 */
export function createLandstripChildEventStreamSession(
  sessionId: string,
  filePath: string,
): AgentEventStreamSession {
  const location = landstripLocationFromPath(filePath);
  let streaming = false;
  let streamingMessage: unknown = null;
  let boundRuntime: PiLandstripRuntimeHandle | null = null;
  let unsubTaskEvents: (() => void) | null = null;
  let unsubStart: (() => void) | null = null;
  let unsubEnd: (() => void) | null = null;
  const listeners = new Set<(event: AgentEventLike) => void>();

  const emit = (event: AgentEventLike): void => {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        // Individual listener errors must not break other streams.
      }
    }
  };

  const detachRuntime = (): void => {
    unsubTaskEvents?.();
    unsubStart?.();
    unsubEnd?.();
    unsubTaskEvents = null;
    unsubStart = null;
    unsubEnd = null;
    boundRuntime = null;
  };

  const bindRuntime = (runtime: PiLandstripRuntimeHandle): void => {
    if (!location || boundRuntime === runtime) return;
    detachRuntime();
    boundRuntime = runtime;

    const currentTask = runtime.listTasks?.().find(
      (entry) => entry.id === location.taskId && entry.kind !== "command",
    );
    streaming = isTaskActive(currentTask);

    unsubTaskEvents = runtime.subscribeTaskEvents?.(location.taskId, (rawEvent) => {
      const event = rawEvent as AgentEventLike;
      if (event.type === "agent_start") streaming = true;
      if (event.type === "message_start" && "message" in event) {
        streamingMessage = event.message;
      } else if (event.type === "message_update" && "message" in event) {
        streamingMessage = event.message;
      } else if (event.type === "message_end") {
        streamingMessage = null;
      }
      if (event.type === "message_end" || event.type === "agent_end" || event.type === "turn_end") {
        invalidateSessionManagerCache(filePath);
      }
      emit(event);
    }) ?? null;

    unsubStart = runtime.on?.("subagent.start", (event) => {
      if (event.context?.taskId !== location.taskId) return;
      streaming = true;
      emit({ type: "agent_start" });
    }) ?? null;

    unsubEnd = runtime.on?.("subagent.end", (event) => {
      if (event.context?.taskId !== location.taskId) return;
      streaming = false;
      streamingMessage = null;
      invalidateSessionManagerCache(filePath);
      emit({
        type: "agent_settled",
        aborted: event.status === "cancelled",
      });
      emit({ type: "prompt_done" });
    }) ?? null;
  };

  const tryBindCurrentParent = (): void => {
    if (!location) return;
    const live = findLiveParent(location.parentSessionId, location.taskId);
    if (live.runtime) bindRuntime(live.runtime);
  };

  tryBindCurrentParent();

  return {
    get isStreaming() {
      if (!boundRuntime) tryBindCurrentParent();
      if (location && boundRuntime) {
        const task = boundRuntime.listTasks?.().find(
          (entry) => entry.id === location.taskId && entry.kind !== "command",
        );
        if (task) streaming = isTaskActive(task);
      }
      return streaming;
    },
    get streamingMessage() {
      return streamingMessage;
    },
    isAlive() {
      return true;
    },
    onEvent(listener: (event: AgentEventLike) => void) {
      listeners.add(listener);
      tryBindCurrentParent();
      const unsubAttach = onLandstripRuntimeAttached((parentId, runtime) => {
        if (location && parentId === location.parentSessionId) {
          bindRuntime(runtime);
        }
      });
      return () => {
        listeners.delete(listener);
        unsubAttach();
        if (listeners.size === 0) detachRuntime();
      };
    },
  };
}

async function ensureParentRuntimeForInteractiveTask(
  location: LandstripChildLocation,
): Promise<ResolvedLiveParent> {
  const live = findLiveParent(location.parentSessionId, location.taskId);
  if (live.parentSession) return live;

  const parentFilePath = await resolveSessionPath(location.parentSessionId);
  const activeExternally = await isExternalLandstripTaskActive({
    parentSessionId: location.parentSessionId,
    taskId: location.taskId,
    childSessionFile: location.sessionFile,
    parentSessionFile: parentFilePath ?? undefined,
  });
  if (activeExternally) {
    throw new Error(
      "This subagent is currently running in an external pi-landstrip process; steer or cancel it from its parent session.",
    );
  }
  if (!parentFilePath) {
    throw new Error(
      "Cannot reach this pi-landstrip subagent's parent session to resume it inside Landstrip's sandbox.",
    );
  }

  const { session: parentSession } = await startRpcSession(location.parentSessionId, parentFilePath, undefined);
  // Wait for session_start so pi-landstrip restores its task records from the parent session file.
  await parentSession.send({ type: "get_state" });
  return findLiveParent(location.parentSessionId, location.taskId);
}

/**
 * Handle a `POST /api/agent/[id]` command targeting a pi-landstrip child
 * session without ever spawning an in-process AgentSession wrapper on its file.
 */
export async function handleLandstripChildCommand(
  sessionId: string,
  filePath: string,
  body: { type: string; [key: string]: unknown },
): Promise<unknown> {
  const location = landstripLocationFromPath(filePath);
  if (!location) {
    throw new Error("Invalid pi-landstrip child session path");
  }

  const type = body.type;
  const live = findLiveParent(location.parentSessionId, location.taskId);

  switch (type) {
    case "get_state": {
      if (live.active && live.runtime) {
        const rawState = (await live.runtime.getTaskState?.(location.taskId).catch(() => undefined)) ?? {};
        return {
          ...rawState,
          isStreaming: true,
          sessionId,
          sessionFile: filePath,
        };
      }
      return {
        isStreaming: false,
        sessionId,
        sessionFile: filePath,
      };
    }

    case "get_messages": {
      invalidateSessionManagerCache(filePath);
      const sm = openSessionManager(filePath);
      return { messages: sm.buildSessionContext().messages };
    }

    case "get_commands":
      return { commands: [] };

    case "get_tools":
      return [];

    case "get_available_models":
      return { models: [] };

    case "abort": {
      if (!live.parentSession) {
        const parentFilePath = await resolveSessionPath(location.parentSessionId);
        const activeExternally = await isExternalLandstripTaskActive({
          parentSessionId: location.parentSessionId,
          taskId: location.taskId,
          childSessionFile: filePath,
          parentSessionFile: parentFilePath ?? undefined,
        });
        if (activeExternally) {
          throw new Error(
            "This subagent is running in an external pi-landstrip process; cancel it from its parent session.",
          );
        }
        return null;
      }
      if (live.active && live.runtime?.cancelTask) {
        await live.runtime.cancelTask(location.taskId);
      } else if (live.active) {
        throw new Error(
          "This subagent is running in pi-landstrip. Update pi-landstrip to cancel it from Pi Web, or cancel it from the parent session.",
        );
      }
      return null;
    }

    case "steer":
    case "follow_up":
    case "prompt": {
      const message = typeof body.message === "string" ? body.message : "";
      if (!message.trim()) throw new Error("Message cannot be empty");
      if (Array.isArray(body.images) && body.images.length > 0) {
        throw new Error("Image attachments are not supported when messaging a pi-landstrip subagent");
      }

      const resolved = type === "prompt"
        ? await ensureParentRuntimeForInteractiveTask(location)
        : live;

      if (!resolved.runtime) {
        const parentFilePath = await resolveSessionPath(location.parentSessionId);
        const activeExternally = !resolved.parentSession && await isExternalLandstripTaskActive({
          parentSessionId: location.parentSessionId,
          taskId: location.taskId,
          childSessionFile: filePath,
          parentSessionFile: parentFilePath ?? undefined,
        });
        if (activeExternally) {
          throw new Error(
            "This subagent is currently running in an external pi-landstrip process; steer it from its parent session.",
          );
        }
        throw new Error(
          "pi-landstrip runtime is unavailable on the parent session; steer or resume this subagent from the parent session.",
        );
      }

      if (resolved.active) {
        const streamingBehavior = body.streamingBehavior === "followUp" || type === "follow_up"
          ? "followUp"
          : "steer";
        if (streamingBehavior === "followUp") {
          if (!resolved.runtime.followUpTask) {
            throw new Error(
              "This subagent is running in pi-landstrip. Update pi-landstrip to send follow-ups from Pi Web, or use the parent session.",
            );
          }
          await resolved.runtime.followUpTask(location.taskId, message);
        } else {
          if (!resolved.runtime.steerTask) {
            throw new Error(
              "This subagent is running in pi-landstrip. Update pi-landstrip to steer it from Pi Web, or steer it from the parent session.",
            );
          }
          await resolved.runtime.steerTask(location.taskId, message);
        }
        return { queued: true };
      }

      if (type === "steer" || type === "follow_up") {
        throw new Error("This pi-landstrip subagent is not currently running");
      }

      if (!resolved.runtime.resumeTask) {
        throw new Error(
          "Update pi-landstrip to resume subagent sessions from Pi Web, or resume it from the parent session.",
        );
      }
      await resolved.runtime.resumeTask(location.taskId, message);
      return null;
    }

    default:
      throw new Error(`Command "${type}" is not supported directly on a pi-landstrip subagent session`);
  }
}
