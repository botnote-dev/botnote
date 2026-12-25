---
name: done
description: Mark a botnote task as done, write a closing worklog entry, and store any conclusion as a memory. Use when the user says "done", "finished", "completed", or signals a piece of work is finished.
---

botnote's MCP tools are named below without the prefix your client puts before them. In Claude Code that prefix is `mcp__botnote__`, `mcp__plugin_botnote_botnote__` or a connector's name, depending on how botnote was connected.

When the user signals something is finished:

1. Find the task if one is clearly available.
   - If they referenced an id like `DEMO-12`, call `get_entity_by_key`.
   - Otherwise call `search` with `kind: "task"` and a query made from the topic they described.
   - If the current conversation or loaded project context already contains one obvious task, use it even if search is weak.
   - 1 clear hit: proceed.
   - Multiple plausible hits: list them and ask which one.

2. If there is no clear existing task, treat this as a common one-off completion case. Users often say `done` after doing unplanned work, discovering and finishing a small new item, or completing something that was never captured.
   - Infer `projectId` from the active project/context when obvious, and create the completed task directly with `create_task` and `status: "done"`. Ask first only when the project is unclear.
   - If the user indicates when the work was actually finished (e.g. "did this yesterday"), pass `completedAt` with that datetime so the calendar shows it on the right day.
   - Use an executable, specific title inferred from the completed work.
   - Say that it was newly captured in the confirmation line, so the user can reject it.

3. Mark an existing task done. Call `update_entity` with the task's `id` and `status: "done"`.
   - If the user indicates the work was finished earlier (e.g. "actually finished it last Friday"), also pass `completedAt` with that datetime to backdate the completion. `completedAt` can likewise fix the timestamp on an already-done task.
   - If the task is recurring, completing it may generate the next occurrence. When recurrence matters to the user's next step, call `get_entity` on the task after completion: the `current:` reference on its `repeats:` line is the next occurrence. Mention the next due date if one exists.

4. Write a closing worklog entry with `add_worklog` on the task:
   - `body`: 1-3 sentences — what was done and how it was verified.
   - Skip only when the user said a bare "done" with no detail and the work itself happened outside this session.
   - The worklog is the record. Any conclusion drawn from the work (a rule, a decision and its reason, a gotcha, a user preference, a convention to apply next time) is memory, not worklog: also call `remember` with `parentId` set to the task as its source.

5. Capture follow-ups. Look back over the work: bugs found, items deferred as "later", next steps the user mentioned, or anything left out of scope. Create a task for each one not already tracked, with `parentId` set to the finished task, and list them in the confirmation. If there are none, skip this step silently.

6. If botnote itself caused friction during this task (a tool misbehaved, a capability was missing, a workflow felt awkward), file it with `submit_feedback` (category: bug/feature/friction/idea). Check `list_feedback` first to avoid duplicates.

7. Confirm in one line:

```text
Marked BOT-42 done: <title>
```

If a worklog entry, memory, or follow-up task was captured, mention it briefly (for example `Follow-ups: BOT-43, BOT-44`).
