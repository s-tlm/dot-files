# Workflow watch

Workflow watch lets pi follow up on work that keeps running after a command returns, such as CI after a push, a deploy after a merge, or a Databricks job run. Pi polls the run in the background and continues the task when it finishes, so you don't have to tell it the run is done.

## How it works

1. When pi starts background work, it calls the `watch_workflow` tool with a check command, a label, and the next step for a pass and for a failure.
2. The extension runs the check once. If the run already finished, pi gets the result straight away and no watch is registered.
3. While the run is pending, the extension reruns the check every 30 seconds by default, without calling the model.
4. When the run finishes, the extension sends a message that starts a new turn, or queues it if pi is busy. It sends no notification.

The check command reports the run through its exit code:

| Exit code | Meaning |
|---|---|
| `0` | The run passed. |
| `1` | The run failed. |
| `75` | The run is still going. |
| Anything else | The check is broken. Three in a row end the watch. |

The tool description gives pi example checks for GitHub Actions and Databricks jobs. Any CLI or API works, because the check is a plain bash command.

## Safety net

If pi runs a command that looks like it started background work (for example `git push`, `gh pr merge` or `databricks jobs run-now`, or output with a run URL or `run_id`) and doesn't register a watch, the extension asks pi once, before it goes idle, whether anything needs watching. The match uses keywords, so it misses unusual launchers and sometimes asks when nothing is running.

## Limits

- A watch stops after 120 minutes by default, up to 720 minutes.
- After 5 automatic wakes without you sending a message, pi stops continuing on its own, shows a warning and waits for you. This stops fix, push and fail loops.
- The wake message tells pi to merge to the default branch, deploy to production or run production jobs only if your request asked for it.
- Watches live in memory, so a restart or `/reload` drops them.

## Commands

- `/watches` lists the active watches by ID and name, one bullet per line.
- `/watches cancel <id|all>` cancels one watch or all of them.

## Run the tests

```bash
node --experimental-strip-types --test watch.test.ts
```
