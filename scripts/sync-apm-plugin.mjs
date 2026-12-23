// Builds plugins/botnote-apm/ from plugins/botnote/: the same skills, agent
// and hooks without the two things APM (microsoft/apm) cannot carry, the
// `userConfig` prompt and the MCP server whose URL comes from it. APM users
// declare the MCP server in their own apm.yml instead.
//
//   node scripts/sync-apm-plugin.mjs           rewrite the copy
//   node scripts/sync-apm-plugin.mjs --check   exit 1 when the copy is stale

import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const SOURCE = "plugins/botnote";
const TARGET = "plugins/botnote-apm";
const SKIPPED = new Set([".mcp.json", ".codex-plugin", ".cursor-plugin"]);
const MANIFEST = ".claude-plugin/plugin.json";

const README = `# botnote plugin for APM

Generated from \`../botnote\` by \`scripts/sync-apm-plugin.mjs\`. Do not edit
these files: change \`plugins/botnote\` and run \`pnpm sync:apm-plugin\`.

This copy carries the skills, the curator agent and the session hooks. It has
no MCP server and no install-time options, because APM declares the server in
your own \`apm.yml\`. See https://botnote.net/docs/agents/apm.
`;

function listFiles(root, rel = "") {
  return readdirSync(join(root, rel), { withFileTypes: true })
    .filter((entry) => rel || !SKIPPED.has(entry.name))
    .flatMap((entry) => {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      return entry.isDirectory() ? listFiles(root, path) : [path];
    })
    .sort();
}

function expected() {
  const files = new Map(listFiles(SOURCE).map((path) => [path, readFileSync(join(SOURCE, path))]));
  const manifest = JSON.parse(files.get(MANIFEST).toString("utf8"));
  delete manifest.userConfig;
  manifest.description =
    "botnote skills, curator subagent and session hooks, for installs through APM. The MCP server is declared in apm.yml.";
  files.set(MANIFEST, Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`));
  files.set("README.md", Buffer.from(README));
  return files;
}

function current() {
  try {
    statSync(TARGET);
  } catch {
    return new Map();
  }
  return new Map(listFiles(TARGET).map((path) => [path, readFileSync(join(TARGET, path))]));
}

const want = expected();

if (process.argv.includes("--check")) {
  const have = current();
  const stale = [...new Set([...want.keys(), ...have.keys()])]
    .filter((path) => !want.has(path) || !have.has(path) || !want.get(path).equals(have.get(path)))
    .sort();
  if (stale.length > 0) {
    console.error(`${TARGET} is out of date with ${SOURCE}. Run: pnpm sync:apm-plugin`);
    for (const path of stale) console.error(`  ${path}`);
    process.exitCode = 1;
  }
} else {
  rmSync(TARGET, { recursive: true, force: true });
  for (const [path, content] of want) {
    mkdirSync(dirname(join(TARGET, path)), { recursive: true });
    writeFileSync(join(TARGET, path), content);
  }
}
