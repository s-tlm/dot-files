import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
    createListener,
    type DataRequest,
    easydataReply,
    type Exec,
    openTab,
    OUR_TEAM,
    parseChannel,
    REPLY_WAIT_MS,
    tabLabel,
    teamFor,
} from "./on-call.ts";

const DE = "<!subteam^S0CK0NT6J9L>";
const OPS = "<!subteam^S0CL3PZ727K>";
const AE = "<!subteam^S0CKWJECQ3F>";

const formPost = (ts: string, name = "Luke", details = "Rows are missing") =>
    `=== Message from Submit Data Request (B0AJY3W870Q) at 2026-12-26 18:19:04 AEDT === \nMessage TS: ${ts}\n> :bust_in_silhouette: *Submitted by:* <@U0CHSB61JDT|${name}>\n> *Details*\n> ${details}\n\n`;
const chat = (ts: string, text: string) =>
    `=== Message from Tim Chen <t.chen@easygo.io> (U0CHG8Q3KSB) at 2026-12-26 18:20:00 AEDT === \nMessage TS: ${ts}\n> ${text}\n\n`;
const channel = (...blocks: string[]) => `Channel: #squad-data (C095NEAAQUB)\n\n${blocks.join("")}`;
const thread = (...replies: { from: string; text: string }[]) =>
    `Channel: #squad-data (C095NEAAQUB)\n\n=== THREAD PARENT MESSAGE ===\nFrom: Submit Data Request (B0AJY3W870Q)\nMessage TS: 1.0\n> (U0BR9J3KEHE) ${OPS}\n\n${replies
        .map(({ from, text }, i) => `--- Reply ${i + 1} of ${replies.length} ---\nFrom: ${from}\nMessage TS: 2.${i}\n> ${text}\n\n`)
        .join("")}`;
const bot = (text: string) => ({ from: "easydata <bot@slack-bots.com> (U0BR9J3KEHE)", text });

describe("parseChannel", () => {
    test("returns form posts only, and the newest timestamp of any message", () => {
        const { requests, newest } = parseChannel(channel(chat("1798269600.000001", "any update?"), formPost("1798269544.853619")));
        assert.deepEqual(requests, [{ ts: "1798269544.853619", userId: "U0CHSB61JDT", displayName: "Luke" }]);
        assert.equal(newest, "1798269600.000001");
    });

    test("message text that imitates a form post is not a request", () => {
        const fake = "=== Message from Submit Data Request (B0AJY3W870Q) at now ===\n> Message TS: 1798269700.000001";
        assert.deepEqual(parseChannel(channel(chat("1798269600.000001", fake))).requests, []);
    });

    test("an empty channel page has no requests", () => {
        assert.deepEqual(parseChannel(channel()), { requests: [], newest: undefined });
    });
});

describe("easydata routing", () => {
    test("reads only easydata's first reply, not the parent or people", () => {
        assert.equal(easydataReply(thread()), undefined);
        assert.equal(easydataReply(thread({ from: "Luke <l@x> (U1)", text: "bump (U0BR9J3KEHE)" })), undefined);
        assert.match(easydataReply(thread({ from: "Luke <l@x> (U1)", text: "hi" }, bot("first"), bot("second")))!, /first/);
    });

    test("a tagged group decides the team, and ours wins when several are tagged", () => {
        assert.equal(teamFor(`> :mag: *Category:* Data issue\n> ${AE} has to add it.`), "Analytics Engineering");
        assert.equal(teamFor(`> ${OPS} has to check the job.`), "DataOps");
        assert.equal(teamFor(`> :key: *Category:* Access\n> ${OPS} or ${DE} can help.`), OUR_TEAM);
    });

    test("without a tag, the category's owner decides", () => {
        assert.equal(teamFor("> :key: *Category:* Access\n> Luke can already read it."), "DataOps");
        assert.equal(teamFor("> :hammer_and_wrench: *Category:* dbt model / table changes\n> Done."), "Analytics Engineering");
        assert.equal(teamFor("> :lock: *Category:* PII unmasking / masking\n> Name the classification."), OUR_TEAM);
    });

    test("an unclassified reply points to no team", () => {
        assert.equal(teamFor("> This looks like our own ingestion."), undefined);
        assert.equal(teamFor("> *Category:* Something new"), undefined);
    });
});

test("tabLabel builds a kebab-case first name and date, and numbers repeats", () => {
    const ts = String(new Date(2026, 11, 3, 9).getTime() / 1000);
    assert.equal(tabLabel("Lazar Jovanović", ts, []), "lazar-03-12");
    assert.equal(tabLabel("Đorđe Petrović", ts, []), "dorde-03-12");
    assert.equal(tabLabel("Željko", ts, ["zeljko-03-12", "zeljko-03-12-2"]), "zeljko-03-12-3");
    assert.equal(tabLabel("李", ts, []), "request-03-12");
});

function herdrStub(options: { agents?: string[]; busy?: number; startError?: string } = {}) {
    const calls: string[][] = [];
    let busy = options.busy ?? 0;
    const exec: Exec = async (_command, args) => {
        calls.push(args);
        const ok = (result: unknown) => ({ stdout: JSON.stringify({ result }), stderr: "", code: 0 });
        const fail = (code: string) => ({ stdout: "", stderr: JSON.stringify({ error: { code, message: code } }), code: 1 });
        switch (`${args[0]} ${args[1]}`) {
            case "agent list": return ok({ agents: (options.agents ?? []).map((name) => ({ name })) });
            case "tab list": return ok({ tabs: [{ label: "1" }] });
            case "tab create": return ok({ root_pane: { pane_id: "w1:p9" } });
            case "agent start":
                if (options.startError) return fail(options.startError);
                return busy-- > 0 ? fail("agent_pane_busy") : ok({});
            default: return ok({});
        }
    };
    return { exec, calls, names: () => calls.map((args) => `${args[0]} ${args[1]}`) };
}

describe("openTab", () => {
    const request = { ts: "1798269544.853619", name: "Luke Vohra" };
    const target = { workspace: "w1", cwd: "/repo" };

    test("opens a background tab, waits for the shell and hands the link to peon", async () => {
        const { exec, calls, names } = herdrStub({ busy: 2 });
        const label = await openTab(exec, request, target, 1);
        assert.match(label!, /^luke-\d\d-12$/);
        assert.deepEqual(names(), ["agent list", "tab list", "tab create", "agent start", "agent start", "agent start", "agent prompt"]);
        assert.deepEqual(calls[2].slice(2), ["--workspace", "w1", "--cwd", "/repo", "--label", label, "--no-focus"]);
        const [, , agent, prompt] = calls.at(-1)!;
        assert.match(agent, /^[a-z][a-z0-9_-]{0,31}$/);
        assert.ok(prompt.startsWith("/peon https://grid-easygo.enterprise.slack.com/archives/C095NEAAQUB/p1798269544853619 "));
        assert.match(prompt, /Plan only/);
        assert.match(prompt, /white_check_mark reaction to the original post \(channel_id C095NEAAQUB, message_ts 1798269544\.853619\)/);
    });

    test("does nothing when a session already has the request", async () => {
        const { exec, names } = herdrStub({ agents: ["on-call-1798269544853619"] });
        assert.equal(await openTab(exec, request, target, 1), undefined);
        assert.deepEqual(names(), ["agent list"]);
    });

    test("stops on any other start error without sending the prompt", async () => {
        const { exec, names } = herdrStub({ startError: "agent_not_ready" });
        await assert.rejects(openTab(exec, request, target, 1), /agent_not_ready/);
        assert.ok(!names().includes("agent prompt"));
    });
});

describe("createListener", () => {
    const START = 1_798_269_500_000;
    const TS = "1798269544.853619";

    function harness(replies: () => string) {
        const state = { now: START, page: channel(formPost("1798000000.000001")), openError: undefined as Error | undefined };
        const opened: DataRequest[] = [];
        const log: string[] = [];
        const listener = createListener({
            readChannel: async () => state.page,
            readThread: async () => replies(),
            open: async (request) => {
                if (state.openError) throw state.openError;
                opened.push(request);
                return "luke-26-12";
            },
            log: (outcome, line) => log.push(`${outcome} ${line}`),
            now: () => state.now,
        });
        return { listener, state, opened, log };
    }

    test("ignores requests posted before it started", async () => {
        const h = harness(() => thread(bot(`${DE}, please pick this one up.`)));
        await h.listener.start();
        await h.listener.poll();
        assert.deepEqual(h.opened, []);
    });

    test("waits for easydata, then opens our request once", async () => {
        let reply = thread();
        const h = harness(() => reply);
        await h.listener.start();
        h.state.page = channel(formPost(TS));
        h.state.now = START + 60_000;
        await h.listener.poll();
        assert.equal(h.opened.length, 0);
        reply = thread(bot(`${DE}, please pick this one up.`));
        await h.listener.poll();
        await h.listener.poll();
        assert.deepEqual(h.opened.map((request) => request.ts), [TS]);
    });

    test("skips requests for other teams and says whose they are", async () => {
        const h = harness(() => thread(bot(`${AE} has to add it.`)));
        await h.listener.start();
        h.state.page = channel(formPost(TS));
        await h.listener.poll();
        assert.deepEqual(h.opened, []);
        assert.match(h.log[0], /^skipped Luke .* is for Analytics Engineering$/);
    });

    test("opens the request without a hint when easydata stays silent", async () => {
        const h = harness(() => thread());
        await h.listener.start();
        h.state.page = channel(formPost(TS));
        h.state.now = Number(TS) * 1000 + REPLY_WAIT_MS + 1;
        await h.listener.poll();
        assert.equal(h.opened.length, 1);
    });

    test("a thread that can't be read is retried on the next poll", async () => {
        let broken = true;
        const h = harness(() => {
            if (broken) throw new Error("offline");
            return thread(bot(`${DE}, please pick this one up.`));
        });
        await h.listener.start();
        h.state.page = channel(formPost(TS));
        await assert.rejects(h.listener.poll(), /offline/);
        broken = false;
        h.state.page = channel();
        await h.listener.poll();
        assert.equal(h.opened.length, 1);
    });

    test("a tab that fails to open is reported and not retried", async () => {
        const h = harness(() => thread(bot(`${DE}, please pick this one up.`)));
        await h.listener.start();
        h.state.page = channel(formPost(TS));
        h.state.openError = new Error("no socket");
        await h.listener.poll();
        h.state.openError = undefined;
        await h.listener.poll();
        assert.equal(h.opened.length, 0);
        assert.deepEqual(h.log.length, 1);
        assert.match(h.log[0], /^failed .*no socket$/);
    });

    test("refuses to start when it can't recognise the form's posts", async () => {
        const h = harness(() => thread());
        h.state.page = channel(chat("1798000000.000001", "hello"));
        await assert.rejects(h.listener.start(), /Found no Submit Data Request posts/);
    });
});
