// Builds { settings, server, client, memory } from env + config (shared by CLI and MCP).

import { loadSettings, createMemory, ConfigError } from './config.js';
import { createClient } from './client.js';

/**
 * @param {{ env?: object, signal?: AbortSignal, requireToken?: boolean }} [options]
 * @throws {ConfigError} when no server or token is configured
 */
export function loadContext({ env = process.env, signal, requireToken = true } = {}) {
  const settings = loadSettings(env);
  if (!settings.server) {
    throw new ConfigError('not logged in — run `self-artifact login --server URL` (or set SELF_ARTIFACT_URL and SELF_ARTIFACT_TOKEN)');
  }
  if (requireToken && !settings.token) {
    throw new ConfigError(settings.tokenNote
      ? `no token for ${settings.server}: ${settings.tokenNote}`
      : `no token saved for ${settings.server} — run \`self-artifact login\` (or set SELF_ARTIFACT_TOKEN)`);
  }
  return {
    settings,
    server: settings.server,
    client: createClient({ server: settings.server, token: settings.token, signal }),
    memory: createMemory(settings.memoryFile),
  };
}
