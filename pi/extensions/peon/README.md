# Peon

Run `/peon <task>` to hand a task to the peon. The command switches the session to Claude Opus 5.6 with high thinking, turns on peon mode and sends your task. Without a task, it turns on peon mode and waits for one. The Herdr Jira board's `d` key runs the same command.

Peon mode adds the instructions in `prompt.md` to the system prompt on every turn, so they last for the whole session and survive compaction. A resumed session keeps its mode. While peon mode is on, the extension blocks `slack_send_message`, `slack_schedule_message` and `slack_add_reaction`, so Slack replies stay as drafts. The one exception is the `white_check_mark` reaction, which the peon adds to an on-call request when you say it's done.

The peon plans the work and waits for your approval. It then launches one `peon-worker` agent per task in parallel. Workers run on Claude Sonnet 5.5 with medium thinking, which `pi/agents/peon-worker.md` sets. They edit only their own files, and the peon reviews their changes, commits and opens the PR.

Run `/peon off` to end peon mode and switch back to the model and thinking level you had before `/peon`.

If the Opus model is missing or has no credentials, `/peon` shows an error and doesn't start peon mode.

## Run the tests

```bash
node --experimental-strip-types --test peon.test.ts
```
