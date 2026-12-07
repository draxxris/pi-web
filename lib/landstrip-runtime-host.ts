// Discovers pi-landstrip's published runtime on a parent session's Pi event bus
// (`landstrip:runtime:register:v3` / `landstrip:runtime:discover:v3`) so Pi Web
// can proxy steering, follow-ups, cancellation, resumption, and live events for
// pi-landstrip child sessions instead of spawning a second in-process agent on
// the same JSONL file.

export type LandstripTaskState =
  | "queued"
  | "running"
  | "completed"
  | "error"
  | "cancelled"
  | "interrupted";

export interface LandstripTaskInfo {
  readonly id: string;
  readonly kind: "subagent" | "command";
  readonly agent: string;
  readonly description: string;
  readonly state: LandstripTaskState;
  readonly sessionFile?: string;
  readonly sessionDir?: string;
  readonly startedAt?: number;
  readonly finishedAt?: number;
}

export type LandstripTaskEventListener = (event: Readonly<Record<string, unknown>>) => void;

export type LandstripRuntimeEvent =
  | { readonly type: "sandbox.changed"; readonly context: Record<string, unknown> }
  | { readonly type: "subagent.start"; readonly context: Record<string, unknown> }
  | {
    readonly type: "subagent.end";
    readonly context: Record<string, unknown>;
    readonly status: "completed" | "cancelled" | "error";
  };

export interface PiLandstripRuntimeHandle {
  readonly version: 3;
  on?<T extends LandstripRuntimeEvent["type"]>(
    type: T,
    handler: (event: Extract<LandstripRuntimeEvent, { type: T }>) => void,
  ): () => void;
  listTasks?(): readonly LandstripTaskInfo[];
  steerTask?(taskId: string, message: string): Promise<void>;
  followUpTask?(taskId: string, message: string): Promise<void>;
  resumeTask?(taskId: string, message: string): Promise<void>;
  cancelTask?(taskId: string): Promise<boolean>;
  getTaskState?(taskId: string): Promise<Record<string, unknown> | undefined>;
  subscribeTaskEvents?(taskId: string, listener: LandstripTaskEventListener): () => void;
}

interface EventBusLike {
  emit(channel: string, data: unknown): void;
  on(channel: string, handler: (data: unknown) => void): () => void;
}

const RUNTIME_VERSION = 3;
const RUNTIME_REGISTER_EVENT = "landstrip:runtime:register:v3";
const RUNTIME_DISCOVER_EVENT = "landstrip:runtime:discover:v3";

type RuntimeAttachListener = (parentSessionId: string, runtime: PiLandstripRuntimeHandle) => void;
const ATTACH_LISTENERS_SYMBOL = Symbol.for("pi-web.landstripRuntimeAttachListeners");

function attachListeners(): Set<RuntimeAttachListener> {
  return ((globalThis as Record<symbol, Set<RuntimeAttachListener>>)[ATTACH_LISTENERS_SYMBOL] ??= new Set());
}

/** Subscribe to newly discovered pi-landstrip runtimes across route bundles. */
export function onLandstripRuntimeAttached(listener: RuntimeAttachListener): () => void {
  const listeners = attachListeners();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isLandstripRuntimeHandle(value: unknown): value is PiLandstripRuntimeHandle {
  return (
    isRecord(value)
    && value.version === RUNTIME_VERSION
    && typeof value.getContext === "function"
    && typeof value.on === "function"
  );
}

/** Extract `<sessionId>` from `<timestamp>_<sessionId>.jsonl`, or null. */
export function extractSessionIdFromFileName(filePath: string | undefined): string | null {
  if (!filePath || !filePath.endsWith(".jsonl")) return null;
  const base = filePath.split(/[/\\]/).pop() ?? "";
  const underscore = base.lastIndexOf("_");
  if (underscore <= 0) return null;
  const id = base.slice(underscore + 1, -".jsonl".length);
  return id || null;
}

export class LandstripRuntimeHost {
  private runtime: PiLandstripRuntimeHandle | null = null;
  private parentSessionId: string | null = null;
  private disposed = false;
  private readonly unsubscribe: () => void;

  constructor(eventBus: EventBusLike) {
    const register = (candidate: unknown): void => {
      if (this.disposed || !isLandstripRuntimeHandle(candidate)) return;
      if (this.runtime === candidate) return;
      this.runtime = candidate;
      this.notifyAttached();
    };

    this.unsubscribe = eventBus.on(RUNTIME_REGISTER_EVENT, (payload) => {
      if (this.disposed || !isRecord(payload) || payload.version !== RUNTIME_VERSION) return;
      register(payload.runtime);
    });

    try {
      eventBus.emit(RUNTIME_DISCOVER_EVENT, {
        version: RUNTIME_VERSION,
        register,
      });
    } catch {
      // Discovery failure must not prevent the session from starting.
    }
  }

  /** Associate this host with its parent session id once the wrapper starts. */
  setParentSessionId(sessionId: string): void {
    this.parentSessionId = sessionId;
    this.notifyAttached();
  }

  getRuntime(): PiLandstripRuntimeHandle | null {
    return this.disposed ? null : this.runtime;
  }

  hasActiveTasks(): boolean {
    const tasks = this.getRuntime()?.listTasks?.() ?? [];
    return tasks.some((task) => task.state === "queued" || task.state === "running");
  }

  activeSubagentChildSessionIds(): string[] {
    const tasks = this.getRuntime()?.listTasks?.() ?? [];
    const ids: string[] = [];
    for (const task of tasks) {
      if (task.kind === "command") continue;
      if (task.state !== "queued" && task.state !== "running") continue;
      const childId = extractSessionIdFromFileName(task.sessionFile);
      if (childId) ids.push(childId);
    }
    return ids;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.runtime = null;
    this.unsubscribe();
  }

  private notifyAttached(): void {
    if (!this.runtime || !this.parentSessionId) return;
    for (const listener of attachListeners()) {
      try {
        listener(this.parentSessionId, this.runtime);
      } catch {
        // Listener errors must never disrupt session startup.
      }
    }
  }
}
