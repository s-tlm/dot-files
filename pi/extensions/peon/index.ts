import { readFileSync } from "node:fs";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

type ThinkingLevel = ReturnType<ExtensionAPI["getThinkingLevel"]>;
type Mode = {
  active: boolean;
  previous?: { provider: string; id: string; thinking: ThinkingLevel };
};

const ENTRY = "peon:mode";
const ORCHESTRATOR = {
  provider: "anthropic",
  id: "claude-opus-5-6",
  thinking: "high" as ThinkingLevel,
};
// Slack is draft-only for the peon. Calls made from codemode reach tool_call under the same names.
export const BLOCKED_TOOLS = new Set([
  "mcp__slack__slack_send_message",
  "mcp__slack__slack_schedule_message",
  "mcp__slack__slack_add_reaction",
]);
// The one reaction allowed: on-call requests get it when the user says they're done.
const isDoneReaction = (event: { toolName: string; input: unknown }) =>
  event.toolName === "mcp__slack__slack_add_reaction" &&
  (event.input as { emoji?: unknown }).emoji === "white_check_mark";
const PROMPT = readFileSync(new URL("./prompt.md", import.meta.url), "utf8");

export default function (pi: ExtensionAPI) {
  let mode: Mode = { active: false };
  const save = (next: Mode) => {
    mode = next;
    pi.appendEntry(ENTRY, next);
  };
  // Rebuild from the active branch so resume and /tree keep the right mode.
  const restore = (ctx: ExtensionContext) => {
    mode = { active: false };
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type === "custom" && entry.customType === ENTRY)
        mode = entry.data as Mode;
    }
  };
  pi.on("session_start", (_event, ctx) => restore(ctx));
  pi.on("session_tree", (_event, ctx) => restore(ctx));

  pi.on("before_agent_start", (event) => {
    const { sections } = event.systemPromptOptions;
    if (mode.active) sections.peon = PROMPT;
    else delete sections.peon;
  });

  pi.on("tool_call", (event) => {
    if (mode.active && BLOCKED_TOOLS.has(event.toolName) && !isDoneReaction(event)) {
      return {
        block: true,
        reason:
          "Peon mode keeps Slack draft-only. Save replies with slack_send_message_draft. The only reaction allowed is white_check_mark, on a finished on-call request.",
      };
    }
  });

  pi.registerCommand("peon", {
    description:
      "Start peon mode on Claude Opus 5.6 (high thinking) with an optional task. /peon off ends it.",
    getArgumentCompletions: (prefix) =>
      "off".startsWith(prefix) ? [{ value: "off", label: "off" }] : null,
    handler: async (args, ctx) => {
      const task = args.trim();
      await ctx.waitForIdle();

      if (task === "off") {
        if (!mode.active) {
          ctx.ui.notify("Peon mode isn't on.", "info");
          return;
        }
        const { previous } = mode;
        save({ active: false });
        const model =
          previous && ctx.modelRegistry.find(previous.provider, previous.id);
        if (previous && model && (await pi.setModel(model))) {
          pi.setThinkingLevel(previous.thinking);
          ctx.ui.notify(
            `Peon mode off. Back on ${previous.provider}/${previous.id} (${previous.thinking}).`,
            "info",
          );
        } else {
          ctx.ui.notify(
            "Peon mode off. Couldn't restore your previous model, so pick one with /model.",
            "warning",
          );
        }
        return;
      }

      // Capture the model to restore before switching, and only on first start so a second /peon keeps it.
      const previous = mode.active
        ? mode.previous
        : ctx.model && {
            provider: ctx.model.provider,
            id: ctx.model.id,
            thinking: pi.getThinkingLevel(),
          };
      const model = ctx.modelRegistry.find(
        ORCHESTRATOR.provider,
        ORCHESTRATOR.id,
      );
      if (!model || !(await pi.setModel(model))) {
        ctx.ui.notify(
          `Peon needs ${ORCHESTRATOR.provider}/${ORCHESTRATOR.id} with working credentials. Peon mode not started.`,
          "error",
        );
        return;
      }
      pi.setThinkingLevel(ORCHESTRATOR.thinking);
      if (!mode.active) save({ active: true, previous });

      if (task) pi.sendUserMessage(task);
      else ctx.ui.notify("Peon mode on. Give the peon a task.", "info");
    },
  });
}
