import * as NodePath from "node:path";

import { defineConfig } from "blume";
import { script } from "blume/analytics";

const CONTENT_ROOT = NodePath.resolve(import.meta.dirname, "../docs/user");

export default defineConfig({
  title: "botnote docs",
  description:
    "How to use botnote, the task and memory store your coding agents share with you, and how to run it yourself.",
  logo: { image: "/logo.svg", text: "botnote", href: "https://botnote.net" },
  github: { owner: "botnote-dev", repo: "botnote", dir: "docs/user" },
  theme: {
    accent: "teal",
    radius: "md",
    mode: "system",
    fonts: {
      mono: "jetbrains-mono",
    },
  },
  content: { root: CONTENT_ROOT },
  markdown: {
    code: { icons: false },
  },
  navigation: {
    sidebar: [
      "/",
      {
        label: "Get started",
        items: ["/quickstart", "/how-it-works"],
      },
      {
        label: "Use with agents",
        items: [
          "/agents",
          "/agents/claude-chatgpt",
          "/agents/claude-code",
          "/agents/codex",
          "/agents/cursor",
          "/agents/other-clients",
          "/agents/apm",
          "/agents/skills",
          "/agents/working-with-agents",
          "/agents/updating",
        ],
      },
      {
        label: "Concepts",
        items: [
          "/concepts/projects",
          "/concepts/tasks",
          "/concepts/worklog",
          "/concepts/memory",
          "/concepts/opening-brief",
          "/concepts/search",
          "/concepts/recurring-tasks",
          "/concepts/okrs",
        ],
      },
      {
        label: "Web app",
        items: ["/app", "/app/inbox", "/app/settings"],
      },
      {
        label: "Teams",
        items: ["/teams", "/teams/sharing"],
      },
      {
        label: "Self-hosting",
        items: [
          "/self-hosting",
          "/self-hosting/docker",
          "/self-hosting/domain",
          "/self-hosting/reverse-proxy",
          "/self-hosting/postgres",
          "/self-hosting/without-docker",
          "/self-hosting/configuration",
          "/self-hosting/security",
          "/self-hosting/embeddings",
          "/self-hosting/upgrading",
          "/self-hosting/backups",
          "/self-hosting/troubleshooting",
        ],
      },
      {
        label: "Reference",
        items: [
          "/reference/cli",
          "/reference/mcp",
          "/reference/rest-api",
          "/reference/export-format",
        ],
      },
    ],
    actions: [{ href: "https://github.com/botnote-dev/botnote", label: "GitHub" }],
    repo: false,
  },
  footer: {
    copyright: `© ${new Date().getFullYear()} botnote · AGPL-3.0 server, MIT clients`,
    links: [
      { label: "GitHub", href: "https://github.com/botnote-dev/botnote" },
      { label: "npm", href: "https://www.npmjs.com/package/botnote" },
      { label: "Security", href: "https://github.com/botnote-dev/botnote/blob/main/SECURITY.md" },
    ],
  },
  ai: { openInChat: false },
  feedback: false,
  analytics: [
    script({
      src: "https://umami.mertwang.top/script.js",
      strategy: "defer",
      attributes: {
        "data-website-id": "61ef4a19-0fee-4728-89bb-1e3992d7cb9f",
        "data-domains": "botnote.net",
        "data-performance": "true",
      },
    }),
    script({
      content: `(() => {
  if (window.__botnoteUmamiWired) return;
  window.__botnoteUmamiWired = true;
  const track = (name, props) => {
    try { window.umami?.track?.(name, props); } catch {}
  };
  window.addEventListener("blume:track", (e) => {
    const detail = e && e.detail;
    if (detail && detail.event) track(detail.event, detail.props);
  });
  document.addEventListener("click", (e) => {
    const target = e.target;
    if (!(target instanceof Element)) return;
    const link = target.closest("a[href]");
    if (link) {
      const href = link.getAttribute("href") || "";
      if (href.startsWith("https://github.com/botnote-dev/botnote")) {
        track("github_click", { placement: "docs", path: location.pathname });
        return;
      }
    }
    const copyBtn = target.closest("[data-blume-copy], [data-blume-copy-page], [data-mcp-copy-url], [data-mcp-copy-claude], [data-mcp-copy-codex], [data-mcp-copy-command]");
    if (copyBtn) {
      const kind = copyBtn.hasAttribute("data-blume-copy")
        ? "code"
        : copyBtn.hasAttribute("data-blume-copy-page")
          ? "markdown"
          : "mcp";
      track("copy_code", { kind, path: location.pathname });
    }
  });
})();`,
    }),
  ],
  // botnote.net serves the site-wide robots.txt; the docs live under /docs.
  seo: { robots: false },
  deployment: {
    site: "https://botnote.net",
    base: process.env.DOCS_BASE ?? "/docs",
  },
});
