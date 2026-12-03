import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import { AgentSession } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const { WebPluginHost } = await jiti.import("./web-plugins.ts");
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

function setup(t, handler = async () => {}, { bus } = {}) {
  let ui;
  const errors = [];
  const inner = {
    sessionId: "extension-ui-test",
    isStreaming: false, isCompacting: false, isBashRunning: false, isIdle: true,
    sessionManager: { getCwd: () => "/tmp" },
    agent: { state: {}, abort() {} },
    abortRetry() {}, abortCompaction() {}, abortBranchSummary() {}, dispose() {},
    clearQueue: () => ({ steering: [], followUp: [] }),
    // Use the SDK's actual command dispatch and idle-agent abort paths.
    prompt: AgentSession.prototype.prompt,
    _tryExecuteExtensionCommand: AgentSession.prototype._tryExecuteExtensionCommand,
    abort: AgentSession.prototype.abort,
    waitForIdle: AgentSession.prototype.waitForIdle,
    _extensionRunner: {
      getCommand: () => ({ handler: () => handler(ui) }),
      createCommandContext: () => ({}),
      emitError: (error) => errors.push(error),
    },
    extensionRunner: {
      getRegisteredCommands: () => [{ invocationName: "choose", sourceInfo: { path: "/ext/game/index.js" } }],
    },
  };
  const wrapper = new AgentSessionWrapper(inner, bus ? { webPlugins: new WebPluginHost(bus) } : {});
  t.after(() => wrapper.destroy());
  ui = wrapper.createExtensionUiContext();
  const events = [];
  wrapper.onEvent((event) => events.push(event));
  return { wrapper, ui, events, errors };
}

for (const method of ["select", "confirm", "input", "editor", "custom"]) {
  test(`Stop unwinds a command waiting on ${method} and closes its UI`, async (t) => {
    let continued = false;
    let disposed = 0;
    const { wrapper, events, errors } = setup(t, async (ui) => {
      if (method === "custom") {
        await ui.custom(() => ({ render: () => ["Choose"], dispose: () => { disposed += 1; } }));
      } else {
        await ui[method]("Choose", method === "select" ? ["A", "B"] : "Details");
      }
      continued = true;
    });
    const sending = wrapper.send({ type: "prompt", message: "/choose" });
    await nextTurn();
    const request = events.find((event) => event.method === method);
    assert.ok(request);
    assert.equal(wrapper.isRunning(), true);

    await wrapper.send({ type: "abort" });
    await sending;
    await nextTurn();
    assert.equal(continued, false);
    assert.equal(wrapper.isRunning(), false);
    assert.equal(wrapper.pendingUiRequests.size, 0);
    assert.equal(wrapper.pendingUiResponses.size, 0);
    assert.equal(wrapper.activeCustomUis.size, 0);
    assert.equal(errors.length, 1);
    assert.match(errors[0].error, /cancelled by Stop/);
    assert.ok(events.some((event) => event.id === request.id && (event.type === "extension_ui_closed" || event.closed)));
    assert.ok(events.some((event) => event.type === "prompt_done"));
    assert.equal(disposed, method === "custom" ? 1 : 0);
    const replay = [];
    wrapper.onEvent((event) => replay.push(event))();
    assert.equal(replay.some((event) => event.id === request.id), false);

    // A later explicit command can ask again; answering still resumes it.
    const nextSending = wrapper.send({ type: "prompt", message: "/choose" });
    await nextTurn();
    const nextRequest = events.findLast((event) => event.method === method && !event.closed);
    assert.notEqual(nextRequest.id, request.id);
    if (method === "custom") wrapper.closeCustomUi(nextRequest.id, "A");
    else await wrapper.send({ type: "extension_ui_response", id: nextRequest.id, value: "A", confirmed: true });
    await nextSending;
    assert.equal(continued, true);
  });
}

test("normal cancel and caller abort keep UI defaults and notify all subscribers", async (t) => {
  const { wrapper, ui, events } = setup(t);
  const pending = ui.select("Choose", ["A"]);
  const request = events.at(-1);
  await wrapper.send({ type: "extension_ui_response", id: request.id, cancelled: true });
  assert.equal(await pending, undefined);
  assert.deepEqual(events.at(-1), { type: "extension_ui_closed", id: request.id });

  const controller = new AbortController();
  const confirm = ui.confirm("Confirm", "Continue?", { signal: controller.signal });
  controller.abort();
  assert.equal(await confirm, false);
  assert.equal(wrapper.pendingUiRequests.size, 0);
});

test("Stop cancels a custom UI factory that has not mounted yet", async (t) => {
  const { wrapper, ui, events } = setup(t);
  let finishFactory;
  let disposed = false;
  const pending = ui.custom(() => new Promise((resolve) => { finishFactory = resolve; }));
  const rejected = assert.rejects(pending, { name: "AbortError" });
  await nextTurn();
  await wrapper.send({ type: "abort" });
  await rejected;
  finishFactory({ render: () => ["Late panel"], dispose: () => { disposed = true; } });
  await nextTurn();
  assert.equal(disposed, true);
  assert.equal(events.some((event) => event.method === "custom"), false);
  assert.equal(wrapper.activeCustomUis.size, 0);
  await assert.rejects(ui.select("Reopen after Stop", ["A"]), { name: "AbortError" });
});

test("Stop before custom UI initialization does not invoke the factory", async (t) => {
  const { wrapper, ui } = setup(t);
  let invoked = false;
  const pending = ui.custom(() => { invoked = true; return { render: () => [] }; });
  const rejected = assert.rejects(pending, { name: "AbortError" });
  await wrapper.send({ type: "abort" });
  await rejected;
  assert.equal(invoked, false);
});

test("an invisible startup overlay completes in onHandle without opening a panel", async (t) => {
  const { wrapper, ui, events } = setup(t);
  let disposed = 0;
  let finish;
  let handle;
  const result = await ui.custom((_tui, _theme, _keys, done) => {
    finish = done;
    return { render: () => { throw new Error("invisible overlay rendered"); }, dispose: () => { disposed += 1; } };
  }, {
    overlay: true,
    overlayOptions: { visible: () => false, nonCapturing: true },
    onHandle: (value) => { handle = value; assert.equal(value.isFocused(), false); finish("ready"); },
  });
  assert.equal(result, "ready");
  assert.equal(disposed, 1);
  assert.equal(handle.isFocused(), false);
  assert.equal(events.some((event) => event.method === "custom" && !event.closed), false);
  assert.equal(wrapper.pendingUiRequests.size, 0);
  assert.equal(wrapper.activeCustomUis.size, 0);
});

test("overlay visibility changes update the same request, including on replay and Stop", async (t) => {
  const { wrapper, ui, events } = setup(t);
  let handle, done, render;
  let visible = true;
  let disposed = 0;
  let inputs = 0;
  const pending = ui.custom((tui, _theme, _keys, finish) => {
    done = finish;
    render = () => tui.requestRender();
    return { render: () => ["Panel"], handleInput: () => { inputs += 1; }, dispose: () => { disposed += 1; } };
  }, { overlay: true, overlayOptions: { visible: () => visible }, onHandle: (value) => { handle = value; } });
  await nextTurn();
  const request = events.find((event) => event.method === "custom" && !event.closed);
  assert.deepEqual(request.lines, ["Panel"]);
  assert.equal(handle.isFocused(), true);
  handle.setHidden(true);
  assert.equal(handle.isHidden(), true);
  assert.equal(handle.isFocused(), false);
  assert.equal(events.at(-1).hidden, true);
  assert.deepEqual(events.at(-1).lines, []);
  await wrapper.send({ type: "extension_ui_input", id: request.id, data: "x" });
  assert.equal(inputs, 0);
  const replay = [];
  wrapper.onEvent((event) => replay.push(event))();
  assert.equal(replay.find((event) => event.id === request.id).hidden, true);
  handle.setHidden(false);
  assert.equal(events.at(-1).id, request.id);
  assert.equal(events.at(-1).hidden, undefined);
  assert.equal(handle.isFocused(), true);
  visible = false;
  render();
  assert.equal(events.at(-1).hidden, true);
  visible = true;
  render();
  assert.deepEqual(events.at(-1).lines, ["Panel"]);
  handle.hide();
  assert.equal(events.at(-1).hidden, true);
  handle.setHidden(true);
  handle.setHidden(false);
  assert.equal(events.at(-1).hidden, true, "hide permanently removes the overlay");
  const rejected = assert.rejects(pending, { name: "AbortError" });
  await wrapper.send({ type: "abort" });
  await rejected;
  done("late");
  assert.equal(disposed, 1);
  assert.equal(wrapper.pendingUiRequests.size, 0);
});

test("dynamic overlay options are resolved once after the factory, for its render width", async (t) => {
  const { ui, events } = setup(t);
  let finish;
  let factoryRan = false;
  let optionCalls = 0;
  const pending = ui.custom((_tui, _theme, _keys, done) => {
    factoryRan = true;
    finish = done;
    return { render: (width) => [`width ${width}`] };
  }, { overlay: true, overlayOptions: () => {
    assert.equal(factoryRan, true);
    optionCalls += 1;
    return { width: 120 };
  } });
  await nextTurn();
  assert.equal(optionCalls, 1);
  assert.deepEqual(events.at(-1).lines, ["width 120"]);
  finish();
  await pending;
});

test("an initially invisible overlay stays pending and can become visible on redraw", async (t) => {
  const { wrapper, ui, events } = setup(t);
  let finish, render, handle;
  let visible = false;
  const pending = ui.custom((tui, _theme, _keys, done) => {
    finish = done;
    render = () => tui.requestRender();
    return { render: () => ["Now visible"] };
  }, { overlay: true, overlayOptions: () => ({ visible: () => visible }), onHandle: (value) => { handle = value; } });
  await nextTurn();
  const request = events.find((event) => event.method === "custom");
  assert.equal(request.hidden, true);
  assert.equal(handle.isHidden(), false, "dimension-based visibility is distinct from setHidden");
  assert.equal(handle.isFocused(), false);
  assert.equal(wrapper.pendingUiRequests.size, 1);
  visible = true;
  render();
  assert.equal(events.at(-1).id, request.id);
  assert.deepEqual(events.at(-1).lines, ["Now visible"]);
  handle.focus();
  assert.equal(handle.isFocused(), true);
  handle.unfocus();
  assert.equal(handle.isFocused(), false);
  finish("done");
  assert.equal(await pending, "done");
  assert.equal(wrapper.pendingUiRequests.size, 0);
});

test("onHandle runs only for overlays, and synchronous hiding never flashes a panel", async (t) => {
  const { wrapper, ui, events } = setup(t);
  let finish, render;
  const hidden = ui.custom((tui, _theme, _keys, done) => {
    finish = done;
    render = () => tui.requestRender();
    return { render: () => ["Should not flash"] };
  }, { overlay: true, onHandle: (handle) => { handle.setHidden(true); render(); } });
  await nextTurn();
  assert.equal(events.filter((event) => event.method === "custom").length, 1);
  assert.equal(events.at(-1).hidden, true);
  finish();
  await hidden;
  let invoked = false;
  const inline = ui.custom((_tui, _theme, _keys, done) => {
    finish = done;
    return { render: () => ["Inline"] };
  }, { onHandle: () => { invoked = true; } });
  await nextTurn();
  assert.equal(invoked, false);
  finish();
  await inline;
  assert.equal(wrapper.activeCustomUis.size, 0);
});

test("a hidden overlay does not report a parked command; showing it does", async (t) => {
  let handle, finish;
  const { wrapper } = setup(t, async (ui) => {
    await ui.custom((_tui, _theme, _keys, done) => {
      finish = done;
      return { render: () => ["Choose"] };
    }, { overlay: true, onHandle: (value) => { handle = value; value.setHidden(true); } });
  });
  const sending = wrapper.send({ type: "prompt", message: "/choose" });
  await nextTurn();
  assert.equal(wrapper.isRunning(), true);
  assert.equal(wrapper.isAwaitingInput(), false);
  handle.setHidden(false);
  assert.equal(wrapper.isAwaitingInput(), true);
  finish();
  await sending;
  assert.equal(wrapper.isAwaitingInput(), false);
});

test("an exception in onHandle cleans up the mounted component", async (t) => {
  const { wrapper, ui, events } = setup(t);
  let disposed = 0;
  await ui.custom(() => ({ render: () => [], dispose: () => { disposed += 1; } }), {
    overlay: true, onHandle: () => { throw new Error("handle failed"); },
  });
  assert.equal(disposed, 1);
  assert.equal(wrapper.activeCustomUis.size, 0);
  assert.ok(events.some((event) => event.type === "extension_error" && event.error === "handle failed"));
});

/** pi's event bus as extensions see it: in-process, synchronous. */
function createBus() {
  const handlers = new Map();
  return {
    on(channel, handler) {
      const list = handlers.get(channel) ?? [];
      list.push(handler);
      handlers.set(channel, list);
      return () => handlers.set(channel, (handlers.get(channel) ?? []).filter((item) => item !== handler));
    },
    emit(channel, data) {
      for (const handler of handlers.get(channel) ?? []) handler(data);
    },
  };
}

/** A command whose custom() claims a web card (ADR 0008), with the game's state as its props. */
function gameCommand(bus, claim) {
  const game = { moves: [] };
  const state = { game, done: undefined, continued: false, render: undefined };
  const handler = async (ui) => {
    await ui.custom((tui, _theme, _keybindings, done) => {
      state.done = done;
      state.render = () => tui.requestRender();
      bus.emit("pi-web/v1/claim-ui", {
        entry: "./web/card.ts",
        props: () => game,
        onMessage: (message) => {
          game.moves.push(message.cell);
          if (message.cell === "boom") throw new Error("bad move");
        },
        ...claim,
      });
      return { render: () => ["Board"] };
    });
    state.continued = true;
  };
  return { state, handler };
}

test("a command's card placed in the panel hands its prompt back: idle, not awaiting, Stop leaves it open", async (t) => {
  const bus = createBus();
  const { state, handler } = gameCommand(bus, { placement: "panel" });
  const { wrapper, events } = setup(t, handler, { bus });
  // The POST is answered once the card is on screen, not when it closes.
  await wrapper.send({ type: "prompt", message: "/choose" });
  const request = events.find((event) => event.method === "custom");
  assert.deepEqual(request.webCard, { placement: "panel", props: { moves: [] } });
  // Resolved as the server resolves it: a drive letter on Windows.
  assert.equal(wrapper.getCustomUiCardModule(request.id).entry, resolve("/ext/game/web/card.ts"));
  assert.equal(wrapper.isRunning(), false);
  assert.equal(wrapper.isAwaitingInput(), false);
  assert.equal(events.filter((event) => event.type === "prompt_done").length, 1);

  await wrapper.send({ type: "abort" });
  await nextTurn();
  assert.equal(wrapper.activeCustomUis.size, 1, "Stop stops a run, not the card");

  await wrapper.send({ type: "custom_ui_result", id: request.id });
  await nextTurn();
  assert.equal(state.continued, true);
  assert.equal(wrapper.activeCustomUis.size, 0);
  assert.equal(wrapper.getCustomUiCardModule(request.id), null);
  assert.equal(events.filter((event) => event.type === "prompt_done").length, 1, "one prompt_done, not a second at the end");
});

test("a card's messages reach onMessage, and each redraw sends its props", async (t) => {
  const bus = createBus();
  const { state, handler } = gameCommand(bus, { placement: "panel" });
  const { wrapper, events } = setup(t, handler, { bus });
  await wrapper.send({ type: "prompt", message: "/choose" });
  const request = events.find((event) => event.method === "custom");

  await wrapper.send({ type: "custom_ui_message", id: request.id, message: { cell: 4 } });
  assert.deepEqual(state.game.moves, [4]);
  assert.deepEqual(events.at(-1).webCard, { placement: "panel", props: { moves: [4] } });

  // The extension's own redraw (the agent's move) sends the props too.
  state.game.moves.push(0);
  state.render();
  assert.deepEqual(events.at(-1).webCard.props, { moves: [4, 0] });

  // Too big, or not JSON: never reaches the extension.
  await wrapper.send({ type: "custom_ui_message", id: request.id, message: { cell: "x".repeat(70_000) } });
  await wrapper.send({ type: "custom_ui_message", id: "other", message: { cell: 1 } });
  assert.deepEqual(state.game.moves, [4, 0]);

  // A handler that throws is reported, and the card stays open.
  await wrapper.send({ type: "custom_ui_message", id: request.id, message: { cell: "boom" } });
  assert.ok(events.some((event) => event.type === "extension_error" && event.event === "web_card_message"));
  assert.equal(wrapper.activeCustomUis.size, 1);
  state.done();
});

test("a float card waits on the person as a panel does; a claim outside a command is ignored", async (t) => {
  const bus = createBus();
  const { handler } = gameCommand(bus, { placement: "float" });
  const { wrapper, ui, events } = setup(t, handler, { bus });

  // Outside a command (a tool call, an event handler) there is no command folder to read from.
  const outside = ui.custom(() => {
    bus.emit("pi-web/v1/claim-ui", { entry: "./web/card.ts", placement: "panel" });
    return { render: () => ["Tool"] };
  });
  await nextTurn();
  const unclaimed = events.findLast((event) => event.method === "custom" && !event.closed);
  assert.equal(unclaimed.webCard, undefined);
  wrapper.closeCustomUi(unclaimed.id, undefined);
  await outside;

  const sending = wrapper.send({ type: "prompt", message: "/choose" });
  await nextTurn();
  const float = events.findLast((event) => event.method === "custom" && !event.closed);
  assert.deepEqual(float.webCard, { placement: "float", props: { moves: [] } });
  assert.equal(wrapper.isRunning(), true);
  assert.equal(wrapper.isAwaitingInput(), true);
  await wrapper.send({ type: "abort" });
  await sending;
  assert.equal(wrapper.activeCustomUis.size, 0, "Stop closes it, as it closes the panel");
});

test("a card module outside the command's folder is not claimed", async (t) => {
  const bus = createBus();
  const { state, handler } = gameCommand(bus, { entry: "../other/card.ts", placement: "panel" });
  const { wrapper, events } = setup(t, handler, { bus });
  const sending = wrapper.send({ type: "prompt", message: "/choose" });
  await nextTurn();
  const request = events.find((event) => event.method === "custom");
  assert.equal(request.webCard, undefined);
  assert.equal(wrapper.isAwaitingInput(), true, "an unclaimed custom() waits as before");
  state.done();
  await sending;
});
