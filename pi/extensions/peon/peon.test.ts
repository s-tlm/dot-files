import assert from "node:assert/strict";
import { test } from "node:test";
import peon, { BLOCKED_TOOLS } from "./index.ts";

type Handler = (event: any, ctx: any) => any;
const OPUS = { provider: "anthropic", id: "claude-opus-5-6" };
const SONNET = { provider: "anthropic", id: "claude-sonnet-5-6" };

function harness(options: { models?: object[]; authorised?: boolean } = {}) {
  const { models = [OPUS, SONNET], authorised = true } = options;
  const handlers = new Map<string, Handler>();
  const entries: { type: string; customType: string; data: unknown }[] = [];
  const sent: string[] = [];
  const notices: { text: string; level: string }[] = [];
  let command: (args: string, ctx: any) => Promise<void> = async () => {};
  const state = {
    model: SONNET as { provider: string; id: string } | undefined,
    thinking: "medium",
  };

  const pi = {
    on: (name: string, handler: Handler) => handlers.set(name, handler),
    registerCommand: (name: string, options: { handler: typeof command }) => {
      assert.equal(name, "peon");
      command = options.handler;
    },
    appendEntry: (customType: string, data: unknown) =>
      entries.push({ type: "custom", customType, data }),
    setModel: async (model: { provider: string; id: string }) => {
      if (authorised) state.model = model;
      return authorised;
    },
    getThinkingLevel: () => state.thinking,
    setThinkingLevel: (level: string) => {
      state.thinking = level;
    },
    sendUserMessage: (text: string) => sent.push(text),
  };
  peon(pi as any);

  const ctx = () => ({
    model: state.model,
    modelRegistry: {
      find: (provider: string, id: string) =>
        models.find((m: any) => m.provider === provider && m.id === id),
    },
    sessionManager: { getBranch: () => entries },
    ui: {
      notify: (text: string, level: string) => notices.push({ text, level }),
    },
    waitForIdle: async () => {},
  });
  const run = (args: string) => command(args, ctx());
  const prompt = () => {
    const event = {
      systemPromptOptions: { sections: {} as Record<string, string> },
    };
    handlers.get("before_agent_start")!(event, ctx());
    return event.systemPromptOptions.sections.peon;
  };
  const call = (toolName: string, input: object = {}) =>
    handlers.get("tool_call")!({ toolName, input }, ctx());
  const reload = () =>
    handlers.get("session_start")!({ reason: "resume" }, ctx());
  return { state, entries, sent, notices, run, prompt, call, reload };
}

test("/peon switches to Opus 5.6 on high thinking, loads the instructions and sends the task", async () => {
  const h = harness();
  await h.run("  DATA-123 fix the feed  ");
  assert.deepEqual(h.state.model, OPUS);
  assert.equal(h.state.thinking, "high");
  assert.deepEqual(h.sent, ["DATA-123 fix the feed"]);
  assert.match(h.prompt()!, /^# Peon: a worker for any task/);
  assert.deepEqual(h.entries.at(-1)!.data, {
    active: true,
    previous: { ...SONNET, thinking: "medium" },
  });
});

test("/peon without a task turns peon mode on and sends nothing", async () => {
  const h = harness();
  await h.run("");
  assert.deepEqual(h.sent, []);
  assert.ok(h.prompt());
  assert.equal(h.notices.at(-1)!.level, "info");
});

test("/peon stops when the model is missing or has no credentials", async () => {
  for (const h of [
    harness({ models: [SONNET] }),
    harness({ authorised: false }),
  ]) {
    await h.run("do the thing");
    assert.deepEqual(h.sent, []);
    assert.equal(h.prompt(), undefined);
    assert.equal(h.state.thinking, "medium");
    assert.equal(h.notices.at(-1)!.level, "error");
  }
});

test("only peon mode blocks Slack sends, schedules and reactions", async () => {
  const h = harness();
  for (const name of BLOCKED_TOOLS) assert.equal(h.call(name), undefined);
  await h.run("go");
  for (const name of BLOCKED_TOOLS) assert.equal(h.call(name).block, true);
  assert.equal(h.call("mcp__slack__slack_send_message_draft"), undefined);
  assert.equal(h.call("bash"), undefined);
});

test("peon mode allows only the white_check_mark reaction", async () => {
  const h = harness();
  await h.run("go");
  const react = (emoji: string) =>
    h.call("mcp__slack__slack_add_reaction", { emoji });
  assert.equal(react("white_check_mark"), undefined);
  assert.equal(react("eyes").block, true);
  assert.equal(
    h.call("mcp__slack__slack_send_message", { emoji: "white_check_mark" }).block,
    true,
  );
});

test("a second /peon keeps the model saved by the first", async () => {
  const h = harness();
  await h.run("first");
  await h.run("second");
  await h.run("off");
  assert.deepEqual(h.state.model, SONNET);
  assert.equal(h.state.thinking, "medium");
});

test("/peon off restores the previous model, drops the instructions and lifts the block", async () => {
  const h = harness();
  await h.run("go");
  await h.run("off");
  assert.deepEqual(h.state.model, SONNET);
  assert.equal(h.state.thinking, "medium");
  assert.equal(h.prompt(), undefined);
  assert.equal(h.call("mcp__slack__slack_send_message"), undefined);
  assert.deepEqual(h.sent, ["go"]);
});

test("/peon off warns when the previous model can't be restored", async () => {
  const h = harness();
  h.state.model = { provider: "gone", id: "model" };
  await h.run("go");
  await h.run("off");
  assert.equal(h.prompt(), undefined);
  assert.equal(h.notices.at(-1)!.level, "warning");
});

test("/peon off without peon mode changes nothing", async () => {
  const h = harness();
  await h.run("off");
  assert.deepEqual(h.state.model, SONNET);
  assert.deepEqual(h.entries, []);
  assert.equal(h.notices.at(-1)!.level, "info");
});

test("a resumed session restores peon mode from its entries", async () => {
  const h = harness();
  await h.run("go");
  h.entries.push({
    type: "custom",
    customType: "peon:mode",
    data: { active: false },
  });
  h.reload();
  assert.equal(h.prompt(), undefined);
  h.entries.pop();
  h.reload();
  assert.ok(h.prompt());
});
