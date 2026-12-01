// CLI dispatcher: `main(argv)` → exit code (undefined while a long-running command keeps going).

import { UsageError, HelpRequest } from './args.js';
import { MAIN_HELP, COMMAND_HELP } from './help.js';
import { VERSION } from './version.js';
import { CancelledError } from './io.js';
import { safeLine, safeBlock } from './text.js';
import * as cmd from './commands.js';

const COMMANDS = {
  login: cmd.login,
  logout: cmd.logout,
  status: cmd.status,
  publish: cmd.publish,
  list: cmd.list,
  info: cmd.info,
  read: cmd.read,
  export: cmd.exportZip,
  share: cmd.share,
  edit: cmd.edit,
  cover: cmd.cover,
  delete: cmd.remove,
  open: cmd.open,
  db: cmd.db,
  mcp: cmd.mcp,
  serve: cmd.serve,
};

function report(err, command, env) {
  if (err instanceof HelpRequest) {
    process.stdout.write(COMMAND_HELP[err.command] || MAIN_HELP);
    return 0;
  }
  if (err instanceof UsageError) {
    const hint = command && Object.hasOwn(COMMAND_HELP, command) ? `self-artifact ${command} --help` : 'self-artifact help';
    process.stderr.write(`self-artifact: ${safeLine(err.message)}\nRun "${hint}" for usage.\n`);
    return 2;
  }
  if (err instanceof CancelledError) {
    process.stderr.write('self-artifact: cancelled\n');
    return 130;
  }
  // Messages can contain server-provided text: escape control characters.
  let message = err?.message || String(err);
  if (err?.status === 401) message += ' — run `self-artifact login` to save a valid token';
  process.stderr.write(`self-artifact: ${safeLine(message)}\n`);
  if (env.SELF_ARTIFACT_DEBUG && err?.stack) process.stderr.write(`${safeBlock(err.stack)}\n`);
  return typeof err?.exitCode === 'number' ? err.exitCode : 1;
}

/**
 * @param {string[]} argv arguments after the program name
 * @param {{ env?: object }} [options]
 * @returns {Promise<number|undefined>}
 */
export async function main(argv = process.argv.slice(2), { env = process.env } = {}) {
  // `self-artifact read … | head` closes the pipe early: exit quietly.
  process.stdout.on('error', (err) => {
    if (err.code === 'EPIPE') process.exit(process.exitCode ?? 0);
    throw err;
  });
  const [command, ...rest] = argv;
  try {
    if (command === undefined) {
      process.stderr.write(MAIN_HELP);
      return 2;
    }
    if (command === 'help' || command === '--help' || command === '-h') {
      const topic = rest[0];
      if (topic === undefined) process.stdout.write(MAIN_HELP);
      else if (Object.hasOwn(COMMAND_HELP, topic)) process.stdout.write(COMMAND_HELP[topic]);
      else throw new UsageError(`unknown command "${topic}"`);
      return 0;
    }
    if (command === '--version' || command === '-v' || command === 'version') {
      process.stdout.write(`${VERSION}\n`);
      return 0;
    }
    if (!Object.hasOwn(COMMANDS, command)) {
      throw new UsageError(command.startsWith('-') ? `unknown option ${command}` : `unknown command "${command}"`);
    }
    return await COMMANDS[command](rest, env);
  } catch (err) {
    return report(err, command, env);
  }
}
