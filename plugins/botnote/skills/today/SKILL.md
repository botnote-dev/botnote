---
name: today
description: "Show today's botnote opening brief: workspace-wide pinned memories, open tasks, and recent activity. Triggered by /today or when the user asks what's on their plate today."
---

botnote's MCP tools are named below without the prefix your client puts before them. In Claude Code that prefix is `mcp__botnote__`, `mcp__plugin_botnote_botnote__` or a connector's name, depending on how botnote was connected.

When invoked:

1. Call `opening_brief` with no `projectId`.

2. Render the returned `markdown` field verbatim. The daemon formats sections such as Projects, Pinned Notes, Open Tasks, and Recent Activity.

3. After the brief, add a single line if a task or project looks worth opening, suggesting `/start-work <TASK-KEY>` to pick up a task or `/start-work <PROJECT-KEY>` for project context.

4. If the user continues into project work, use recall/search for prior context, remember conclusions (decisions, preferences, gotchas) as they are drawn, and record what happened on the task with add_worklog when pausing.

5. Do not call other tools unless the user follows up. The brief is the deliverable.
