# On call

Run `/on-call` to listen to #squad-data and open a peon session for each new data engineering request. Run `/on-call off` or press Esc to stop. Request tabs that are already open keep running.

Start it from a pi session inside Herdr, in the `easygo-data-platform` checkout. New tabs open in the same Herdr workspace and directory. Keep the session for listening only, because it shows as working and queues anything you type until you stop it.

## How it works

1. The extension checks the channel every 60 seconds for posts from the "Submit Data Request" form. Checks don't call the model.
2. It waits for the `easydata` bot's first reply, which usually takes less than 2 minutes, and works out which team owns the request. A tagged on-call group decides. Without a tag, the category's owner decides.
3. Requests for DataOps or Analytics Engineering are skipped. The listening session lists each one with its link.
4. A data engineering request gets a background tab named after the requester and the date, for example `lazar-23-12`, or `lazar-23-12-2` for a second request that day. Pi starts in the tab and runs `/peon <link>`.
5. Peon answers questions and drafts the reply in the thread. For a change, it presents a plan and waits for your approval before it creates tickets or edits code.
6. When you tell the peon the request is done, it adds a :white_check_mark: reaction to the original post. Requests you close without telling the peon don't get one.

If the bot doesn't reply within 5 minutes, or its reply doesn't point to a team, the request opens anyway.

## Limits

- It only sees requests posted while it's listening. For an earlier or skipped request, run `/peon <link>` yourself.
- Your Mac must be awake. After sleep, it picks up what it missed.
- A restart or `/reload` stops it.
- If a tab fails to open, you get a notification with the link. The extension doesn't retry, because the prompt may have been delivered.
- The team IDs and categories in `on-call.ts` are copied from `agents/easydata` in `easygo-data-ai-ops`. Update them when the bot's change.

## Run the tests

```bash
node --experimental-strip-types --test on-call.test.ts
```
