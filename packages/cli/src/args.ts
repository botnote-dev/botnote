export interface Args {
  positional: string[];
  flags: Record<string, string | true>;
}

/** `value` flags consume the next argument, `boolean` flags never do. */
export type FlagSpec = Record<string, "value" | "boolean">;

/** A mistake in how the command was typed; exits with status 2. */
export class UsageError extends Error {}

export const GLOBAL_FLAGS: FlagSpec = { help: "boolean", verbose: "boolean" };

function flagList(spec: FlagSpec): string {
  const names = Object.keys(spec).sort();
  return names.length ? names.map((n) => `--${n}`).join(", ") : "none";
}

/**
 * With a spec, an unknown flag or a value flag without a value is an error.
 * Without one (a command this table does not know) parsing is permissive: a
 * flag takes the next argument unless that argument is itself a flag.
 */
export function parseArgs(argv: string[], spec: FlagSpec | null = null, command = ""): Args {
  const positional: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (!a.startsWith("--")) {
      positional.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const key = eq === -1 ? a.slice(2) : a.slice(2, eq);
    const inline = eq === -1 ? undefined : a.slice(eq + 1);
    const next = argv[i + 1];
    if (!spec) {
      if (inline !== undefined) flags[key] = inline;
      else if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else flags[key] = true;
      continue;
    }
    const type = spec[key] ?? GLOBAL_FLAGS[key];
    if (!type) {
      throw new UsageError(
        `unknown flag --${key} for \`botnote ${command}\` — valid flags: ${flagList(spec)} (plus --verbose, --help)`
      );
    }
    if (type === "boolean") {
      if (inline !== undefined) throw new UsageError(`--${key} does not take a value`);
      flags[key] = true;
      continue;
    }
    if (inline !== undefined) flags[key] = inline;
    else if (next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      i++;
    } else {
      throw new UsageError(`--${key} needs a value`);
    }
  }
  return { positional, flags };
}
