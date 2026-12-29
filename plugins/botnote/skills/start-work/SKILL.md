---
name: start-work
description: Start or resume focused work from a botnote task key/id, loading the task plus its project context. Also supports project-key context loading when the user has not chosen a task yet. Triggered by /start-work TASK-KEY, /start-work PROJECT-KEY, or when the user asks to pick up work.
---

botnote's MCP tools are named below without the prefix your client puts before them. In Claude Code that prefix is `mcp__botnote__`, `mcp__plugin_botnote_botnote__` or a connector's name, depending on how botnote was connected.

Prefer task-first starts. Project-only starts are for orientation before a task is chosen.

Argument: `<task-key-or-project-key>`.

1. Resolve the argument.
   - If it looks like a task key, such as `BOT-42` or `T2DF-7`, call `get_entity_by_key` with `key: "<KEY>"`.
   - If the exact task is not found, call `search` with `kind: "task"` and a query made from the argument, then ask the user to choose if there is more than one plausible match.
   - If it looks like a project key, such as `BOT` or `T2DF`, call `get_project` with `key: "<KEY>"`.
   - If neither path resolves, call `list_projects` and ask the user which project or task they meant.

2. When a task is resolved:
   - Confirm the entity is a task. If it is not, briefly say what was found and ask for a task key.
   - Use the task's `projectId` when present and call `opening_brief` with that `projectId`; otherwise call `opening_brief` without a `projectId`.
   - If the task is `open`, update it to `in_progress` with `update_entity`, `actorKind: "agent"`, and an idempotency key for this start-work action.
   - If the task is already `in_progress`, continue without changing it, and call `list_worklog` with the task id — the worklog records what previous sessions did and where they stopped. Summarize the latest entry in the focused-task summary.
   - If the task is `done` or `rejected` (cancelled — say "cancelled" to the user), do not reopen it automatically; ask whether the user wants to reopen or only review context.

3. When only a project is resolved:
   - Call `opening_brief` with the resolved `projectId`.
   - Render the brief and ask which task the user wants to start. Do not auto-pick a task unless the user clearly named one.

4. Render the brief's `markdown` field verbatim. It includes:
   - the project description
   - pinned memories
   - open tasks
   - recent activity

5. For task starts, add a concise focused-task summary after the brief:
   - task key/title
   - status
   - due date and priority when present
   - recurrence cadence when the task is recurring (the `recurrence` field of the task)
   - one-line next action if it is obvious from the task body

6. Treat botnote as working memory while doing the work.
   - Use `search` or `/botnote:recall` when prior decisions, related memories, similar tasks, or missing context could matter.
   - Memory (`remember` or `/botnote:remember`) is for conclusions you would apply again: a decision and its reason, a user preference, a gotcha, a convention. Project-level or wider. Store it when you draw it, with `parentId` set to this task as its source.
   - Worklog (`add_worklog`) is the record of what happened on this task: what was done, what's next, and any blockers. Write one when pausing (session ending, switching focus, blocked); the next session resumes from it.
   - When new work emerges that is outside the current task's scope (a discovered bug, a follow-up, a deferred "later" item), create a task for it right away with `create_task` and `parentId` set to the current task, then mention it in one line (`Added BOT-56: <title>`). Do not silently do it or let it drop. Ask first only when it belongs to a different, unclear project.
   - If the work turns out bigger than one focused session, split it: keep the current task as the parent and create small subtasks under it.

7. After loading the focused context, ask the user what they want to do next unless they already gave a concrete implementation request.

This skill starts a focused working session. It may mark an open task `in_progress` and create follow-up subtasks, but it should not cancel work or create replacement tasks without user confirmation. Mark a task done once its work is delivered; if only a later check remains, give that its own dated task.
