import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});

const { LandstripRuntimeHost } = await jiti.import("./landstrip-runtime-host.ts");
const { parseLandstripSessionPath } = await jiti.import("./landstrip-subagents.ts");
const { startRpcSession, getRunningRpcSessionIds } = await jiti.import("./rpc-manager.ts");
const {
  createLandstripChildEventStreamSession,
  getLandstripChildAgentStatus,
  handleLandstripChildCommand,
  renewLandstripChildLease,
} = await jiti.import("./landstrip-child-proxy.ts");

const PARENT = "01a2521a-ef5a-73c0-9a32-eb3e37328999";
const TASK = "3f697e11-5f84-403d-869d-ee0e68eef25a";
const CHILD = "01a25248-5812-762e-b9ac-4c1cf8a4268f";

function makeEventBus() {
  const map = new Map();
  return {
    on(channel, handler) {
      const set = map.get(channel) ?? new Set();
      set.add(handler);
      map.set(channel, set);
      return () => set.delete(handler);
    },
    emit(channel, data) {
      for (const handler of [...(map.get(channel) ?? [])]) handler(data);
    },
  };
}

async function setupEnv(t) {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-landstrip-proxy-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousRegistry = globalThis.__piSessions;
  process.env.PI_CODING_AGENT_DIR = dir;
  globalThis.__piSessions = new Map();
  t.after(async () => {
    globalThis.__piSessions = previousRegistry;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(dir, { recursive: true, force: true });
  });

  const parentFile = join(dir, "sessions", "--work-saturn--", `2026-12-07T20-03-46-650Z_${PARENT}.jsonl`);
  const childFile = join(dir, "sessions", "pi-landstrip", PARENT, TASK, `2026-12-07T20-53-22-579Z_${CHILD}.jsonl`);
  await mkdir(join(parentFile, ".."), { recursive: true });
  await mkdir(join(childFile, ".."), { recursive: true });
  const parentEntries = [
    { type: "session", version: 3, id: PARENT, timestamp: "2026-12-07T20:03:46.650Z", cwd: "/work/saturn" },
    {
      type: "custom",
      id: "task-rec-1",
      parentId: null,
      timestamp: "2026-12-07T20:53:23.000Z",
      customType: "landstrip.task",
      data: {
        id: TASK,
        parentSessionId: PARENT,
        agent: "pawn",
        description: "Recreate diagram",
        state: "running",
        depth: 0,
        sessionFile: childFile,
      },
    },
  ];
  const childEntries = [
    { type: "session", version: 3, id: CHILD, timestamp: "2026-12-07T20:53:22.579Z", cwd: "/work/saturn" },
    {
      type: "message",
      id: "m1",
      parentId: null,
      timestamp: "2026-12-07T20:53:25.000Z",
      message: { role: "user", content: "Build diagram", timestamp: 1796676805000 },
    },
  ];
  await writeFile(parentFile, `${parentEntries.map((e) => JSON.stringify(e)).join("\n")}\n`);
  await writeFile(childFile, `${childEntries.map((e) => JSON.stringify(e)).join("\n")}\n`);
  return { dir, parentFile, childFile };
}

function makeFakeRuntime(childFile, initialState = "running") {
  let state = initialState;
  const steered = [];
  const followedUp = [];
  const resumed = [];
  let cancelledCount = 0;
  const taskListeners = new Set();
  const runtimeListeners = new Map();

  const runtime = {
    version: 3,
    getContext: () => ({ version: 3, host: "pi", role: "primary", sandbox: "enabled", cwd: "/work/saturn", depth: 0 }),
    on(type, handler) {
      const set = runtimeListeners.get(type) ?? new Set();
      set.add(handler);
      runtimeListeners.set(type, set);
      return () => set.delete(handler);
    },
    listTasks: () => [{
      id: TASK,
      kind: "subagent",
      agent: "pawn",
      description: "Recreate diagram",
      state,
      sessionFile: childFile,
    }],
    async steerTask(taskId, message) {
      assert.equal(taskId, TASK);
      steered.push(message);
    },
    async followUpTask(taskId, message) {
      assert.equal(taskId, TASK);
      followedUp.push(message);
    },
    async resumeTask(taskId, message) {
      assert.equal(taskId, TASK);
      resumed.push(message);
      state = "running";
    },
    async cancelTask(taskId) {
      assert.equal(taskId, TASK);
      cancelledCount += 1;
      state = "cancelled";
      return true;
    },
    async getTaskState(taskId) {
      assert.equal(taskId, TASK);
      return { isStreaming: state === "running", model: { provider: "anthropic", id: "opus" }, systemPrompt: "secret" };
    },
    subscribeTaskEvents(taskId, listener) {
      assert.equal(taskId, TASK);
      taskListeners.add(listener);
      return () => taskListeners.delete(listener);
    },
  };

  return {
    runtime,
    steered,
    followedUp,
    resumed,
    getCancelledCount: () => cancelledCount,
    setState: (next) => { state = next; },
    emitTaskEvent: (event) => { for (const l of taskListeners) l(event); },
    emitRuntimeEvent: (event) => {
      for (const l of runtimeListeners.get(event.type) ?? []) l(event);
    },
  };
}

test("parseLandstripSessionPath parses valid paths and rejects outside paths", async (t) => {
  const { dir, childFile, parentFile } = await setupEnv(t);
  assert.deepEqual(parseLandstripSessionPath(childFile, dir), {
    parentSessionId: PARENT,
    taskId: TASK,
  });
  assert.equal(parseLandstripSessionPath(parentFile, dir), null);
});

test("startRpcSession refuses to spawn an in-process wrapper on a pi-landstrip child file", async (t) => {
  const { childFile } = await setupEnv(t);
  await assert.rejects(
    () => startRpcSession(CHILD, childFile, "/work/saturn"),
    /Cannot start an in-process session wrapper for a pi-landstrip child session/,
  );
});

test("LandstripRuntimeHost discovers runtime on eventBus and proxies prompt/steer/follow_up/abort/resume", async (t) => {
  const { parentFile, childFile } = await setupEnv(t);
  const bus = makeEventBus();
  const host = new LandstripRuntimeHost(bus);
  t.after(() => host.dispose());

  const fake = makeFakeRuntime(childFile, "running");
  bus.emit("landstrip:runtime:register:v3", { version: 3, runtime: fake.runtime });
  host.setParentSessionId(PARENT);

  assert.equal(host.hasActiveTasks(), true);
  assert.deepEqual(host.activeSubagentChildSessionIds(), [CHILD]);

  let idleRenewals = 0;
  globalThis.__piSessions.set(PARENT, {
    sessionId: PARENT,
    sessionFile: parentFile,
    isAlive: () => true,
    isRunning: () => false,
    renewIdleTimer: () => { idleRenewals += 1; },
    getLandstripRuntime: () => host.getRuntime(),
    getActiveLandstripChildSessionIds: () => host.activeSubagentChildSessionIds(),
  });

  // getRunningRpcSessionIds includes active pi-landstrip child sessions
  assert.deepEqual(getRunningRpcSessionIds(), [CHILD]);

  // GET status + lease
  const status = await getLandstripChildAgentStatus(CHILD, false);
  assert.equal(status?.running, true);
  assert.equal(status?.state?.isStreaming, true);
  assert.equal("systemPrompt" in (status?.state ?? {}), false);

  const lease = await renewLandstripChildLease(CHILD);
  assert.equal(lease?.running, true);
  assert.equal(idleRenewals, 1);

  // Active task: prompt steers by default, followUp queues follow-up, abort cancels
  const steerRes = await handleLandstripChildCommand(CHILD, childFile, { type: "prompt", message: "hello?" });
  assert.deepEqual(steerRes, { queued: true });
  assert.deepEqual(fake.steered, ["hello?"]);

  const followRes = await handleLandstripChildCommand(CHILD, childFile, {
    type: "prompt",
    message: "next step",
    streamingBehavior: "followUp",
  });
  assert.deepEqual(followRes, { queued: true });
  assert.deepEqual(fake.followedUp, ["next step"]);

  await handleLandstripChildCommand(CHILD, childFile, { type: "abort" });
  assert.equal(fake.getCancelledCount(), 1);

  // Finished task: prompt resumes via pi-landstrip instead of starting a local wrapper
  const resumeRes = await handleLandstripChildCommand(CHILD, childFile, { type: "prompt", message: "try again" });
  assert.equal(resumeRes, null);
  assert.deepEqual(fake.resumed, ["try again"]);

  // get_messages reads fresh from disk
  const msgs = await handleLandstripChildCommand(CHILD, childFile, { type: "get_messages" });
  assert.equal(msgs.messages.length, 1);
  assert.equal(msgs.messages[0].role, "user");
});

test("createLandstripChildEventStreamSession streams live worker events and settles on subagent.end", async (t) => {
  const { parentFile, childFile } = await setupEnv(t);
  const bus = makeEventBus();
  const host = new LandstripRuntimeHost(bus);
  t.after(() => host.dispose());

  // Open SSE stream BEFORE parent attaches runtime to verify late binding too
  const streamSession = createLandstripChildEventStreamSession(CHILD, childFile);
  const received = [];
  const off = streamSession.onEvent((event) => received.push(event));
  t.after(() => off());

  const fake = makeFakeRuntime(childFile, "running");
  globalThis.__piSessions.set(PARENT, {
    sessionId: PARENT,
    sessionFile: parentFile,
    isAlive: () => true,
    isRunning: () => false,
    getLandstripRuntime: () => host.getRuntime(),
  });
  bus.emit("landstrip:runtime:register:v3", { version: 3, runtime: fake.runtime });
  host.setParentSessionId(PARENT);

  assert.equal(streamSession.isStreaming, true);
  fake.emitTaskEvent({ type: "message_start", message: { role: "assistant", content: [] } });
  assert.deepEqual(streamSession.streamingMessage, { role: "assistant", content: [] });
  fake.emitTaskEvent({ type: "tool_execution_start", toolName: "read" });
  fake.setState("completed");
  fake.emitRuntimeEvent({ type: "subagent.end", context: { taskId: TASK }, status: "completed" });

  assert.equal(streamSession.isStreaming, false);
  assert.equal(streamSession.streamingMessage, null);
  assert.deepEqual(
    received.map((e) => e.type),
    ["message_start", "tool_execution_start", "agent_settled", "prompt_done"],
  );
});

test("blocks prompting when an external pi-landstrip process owns an active task", async (t) => {
  const { childFile } = await setupEnv(t);
  // Parent is NOT in globalThis.__piSessions (simulates external CLI pi run)
  await assert.rejects(
    () => handleLandstripChildCommand(CHILD, childFile, { type: "prompt", message: "hello?" }),
    /running in an external pi-landstrip process/,
  );
  const status = await getLandstripChildAgentStatus(CHILD, false);
  assert.equal(status?.running, true);
});

test("blocks prompting when an older pi-landstrip lacks steerTask on an active task", async (t) => {
  const { parentFile, childFile } = await setupEnv(t);
  const legacyRuntime = {
    version: 3,
    getContext: () => ({}),
    on: () => () => {},
    listTasks: () => [{ id: TASK, kind: "subagent", agent: "pawn", description: "d", state: "running", sessionFile: childFile }],
  };
  globalThis.__piSessions.set(PARENT, {
    sessionId: PARENT,
    sessionFile: parentFile,
    isAlive: () => true,
    isRunning: () => false,
    getLandstripRuntime: () => legacyRuntime,
  });
  await assert.rejects(
    () => handleLandstripChildCommand(CHILD, childFile, { type: "prompt", message: "hello?" }),
    /Update pi-landstrip to steer it from Pi Web/,
  );
});
