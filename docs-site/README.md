# docs-site

Builds the botnote documentation served at <https://botnote.net/docs>.

The pages themselves are plain Markdown (`.mdx`) in [`../docs/user/`](../docs/user/),
next to the code they describe, so a change to behavior and the change to its
documentation land in the same pull request. This directory only holds the
site generator ([Blume](https://useblume.dev)) and its configuration. It is its
own pnpm project with its own lockfile, like `web/`, and needs Node 22.19+.

```bash
pnpm --dir docs-site install
pnpm --dir docs-site dev       # http://localhost:4321/docs
pnpm --dir docs-site build     # static site in docs-site/dist/, served under /docs
pnpm --dir docs-site check     # broken links, anchors and config warnings
```

The sidebar is the `navigation.sidebar` list in
[`blume.config.ts`](blume.config.ts). A new page must be added there, or it is
built but cannot be reached from the navigation.

Every built site also serves the agent-facing copies Blume generates:
`/docs/llms.txt`, `/docs/llms-full.txt` and a raw Markdown copy of every page at
its URL plus `.md`.

## Where the site is served

The output of `pnpm build` is static files under the base path `/docs`
(`DOCS_BASE` overrides it). The botnote.net deployment, which lives in the
private hosted-edition repository, checks out this public repository, runs the
build, and serves `docs-site/dist/` at `botnote.net/docs`. Nothing is copied
into that repository by hand, and the daemon does not bundle the docs: a
self-hosted instance links to botnote.net/docs.

## Writing conventions

Readers are two audiences at once: a person setting botnote up or using the
web app, and a coding agent that reads the same page (often as raw Markdown)
to act on it. Write so that both can act on a page without reading another.

- **Plain Markdown with `.mdx` extension.** Pages use standard Markdown plus
  GitHub alerts (`> [!NOTE]`, `> [!TIP]`, `> [!WARNING]`, `> [!CAUTION]`,
  `> [!IMPORTANT]`), so they read cleanly on GitHub and render as styled
  callouts in Blume (Blume turns GitHub alerts into callouts in `.mdx`, not
  `.md`). Do not use custom JSX components or `:::` directives. Use `{/* ... */}`
  for comments and `[url](url)` instead of `<url>` autolinks.
- **Frontmatter** on every page: `title` (sentence case, short, what the page
  is about) and `description` (one sentence, what the reader can do after
  reading it). The description is shown under the title, in search results,
  in `llms.txt` and in link previews, so do not repeat it as the first
  paragraph.
- **Links** between pages are relative links to the `.mdx` file
  (`[Opening brief](../concepts/opening-brief.mdx)`), so they work on GitHub
  and in the site. Link the first mention of a concept to its page.
- **Voice.** Second person, present tense, short sentences, concrete nouns.
  Say what happens, not how great it is. No marketing words ("seamless",
  "powerful", "simply"). Name UI elements in bold as they read on screen:
  **Settings → API tokens**.
- **Lead with the task.** Open with one or two sentences of context, then the
  steps or the facts. Put the common path first and the edge cases after.
- **Show what to say to the agent.** botnote is mostly driven through a coding
  agent, so usage pages include the sentence a person types (in a `text` code
  block) next to the CLI command or UI step that does the same thing.
- **Exact and checkable.** Commands, flags, environment variables, defaults
  and tool names must match the code. When the code and an older document
  disagree, the code wins. Do not document planned features.
- **One home per fact.** Each fact is explained on one page and linked from
  the others. Reference pages list everything; guide pages explain the parts
  a reader needs and link to the reference for the rest.
- **Hosted and self-hosted.** Usage pages describe the product, whatever
  runs it. Where something only applies to a self-hosted instance (environment
  variables, the server's shell, loopback trust), say so in one line and link
  to the self-hosting section.
- **Example values.** Use `https://notes.example.com` for an instance URL,
  `you@example.com` for an email, `OPS` / `OPS-12` for a project key and task,
  and `bn_...` for a token.
