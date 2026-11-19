// Hand-rolled argument parsing for the CLI (no dependencies).
//
// Supports `--flag value`, `--flag=value`, boolean flags, `--no-<flag>` for flags declared
// negatable, repeatable flags, short aliases (`-q TEXT`), and the `--` terminator. A lone `-`
// is a positional (used for "read from stdin").

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
    this.exitCode = 2;
  }
}

// Thrown when `--help` / `-h` is given to a subcommand; main() prints that command's help.
export class HelpRequest extends Error {
  constructor(command) {
    super(`help for ${command}`);
    this.name = 'HelpRequest';
    this.command = command;
  }
}

/**
 * @param {string[]} argv
 * @param {{ string?: string[], boolean?: string[], multiple?: string[], negatable?: string[],
 *           alias?: Record<string, string> }} spec
 *   string: flags taking a value; multiple: value flags that may repeat (collected in an array);
 *   boolean: switches; negatable: booleans that also accept `--no-<name>` (sets false);
 *   alias: alternative names (`q` → `query` makes `-q` work).
 * @returns {{ flags: Record<string, any>, positionals: string[] }}
 */
export function parseArgs(argv, spec = {}) {
  const multiple = new Set(spec.multiple || []);
  const strings = new Set([...(spec.string || []), ...multiple]);
  const booleans = new Set(spec.boolean || []);
  const negatable = new Set(spec.negatable || []);
  const alias = spec.alias || {};
  const flags = {};
  const positionals = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '-' || !arg.startsWith('-')) {
      positionals.push(arg);
      continue;
    }
    const long = arg.startsWith('--');
    const eq = arg.indexOf('=');
    let name = arg.slice(long ? 2 : 1, eq === -1 ? undefined : eq);
    const display = (long ? '--' : '-') + name;
    let value = eq === -1 ? undefined : arg.slice(eq + 1);
    if (Object.hasOwn(alias, name)) name = alias[name];
    else if (!long) throw new UsageError(`unknown option ${display}`);

    if (name.startsWith('no-') && negatable.has(name.slice(3))) {
      if (value !== undefined) throw new UsageError(`option ${display} does not take a value`);
      flags[name.slice(3)] = false;
      continue;
    }
    if (booleans.has(name)) {
      if (value === undefined) flags[name] = true;
      else if (value === 'true' || value === 'false') flags[name] = value === 'true';
      else throw new UsageError(`option ${display} does not take a value`);
      continue;
    }
    if (strings.has(name)) {
      if (value === undefined) {
        const next = argv[i + 1];
        // Values may start with a single dash ("-", "-1"), but "--x" is almost certainly a
        // forgotten value followed by the next option.
        if (next === undefined || next.startsWith('--')) {
          throw new UsageError(`option ${display} requires a value`);
        }
        value = next;
        i++;
      }
      if (multiple.has(name)) (flags[name] ||= []).push(value);
      else flags[name] = value;
      continue;
    }
    throw new UsageError(`unknown option ${display}`);
  }
  return { flags, positionals };
}

/** Parse an integer flag value (undefined stays undefined). */
export function intFlag(flags, name, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = flags[name];
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(String(raw).trim())) throw new UsageError(`--${name} must be a whole number (got "${raw}")`);
  const n = Number(String(raw).trim());
  if (n < min || n > max) {
    throw new UsageError(`--${name} must be between ${min} and ${max} (got ${n})`);
  }
  return n;
}

/** Throw a UsageError unless the number of positionals is within [min, max]. */
export function expectPositionals(positionals, { min = 0, max = min, usage }) {
  if (positionals.length < min) throw new UsageError(`missing argument — usage: ${usage}`);
  if (positionals.length > max) {
    throw new UsageError(`unexpected argument "${positionals[max]}" — usage: ${usage}`);
  }
}
