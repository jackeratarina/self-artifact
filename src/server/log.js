// Logging. Request lines: "<iso> <method> <path> <status> <ms>ms" on stdout, with content
// capabilities redacted and query strings dropped (the caller passes the path only).
// `option`: true → stdout/stderr, false → silent, function(line, level) → custom sink.

export function redactPath(p) {
  let s = String(p);
  if (s.length > 1024) s = `${s.slice(0, 1024)}...`;
  s = s.replace(/[\u0000-\u001f\u007f]/g, '?');
  if (s.startsWith('/c/')) {
    const parts = s.split('/'); // ['', 'c', id, version, cap, ...path]
    if (parts.length > 4) parts[4] = '***';
    s = parts.join('/');
  }
  return s;
}

export function createLogger(option = true) {
  const write = (level, line) => {
    if (option === false || option === null) return;
    if (typeof option === 'function') {
      option(line, level);
      return;
    }
    (level === 'info' ? process.stdout : process.stderr).write(`${line}\n`);
  };
  const stamp = () => new Date().toISOString();
  return {
    request(method, path, status, ms) {
      write('info', `${stamp()} ${String(method).slice(0, 16)} ${redactPath(path)} ${status} ${Math.round(ms)}ms`);
    },
    info(message) {
      write('info', `${stamp()} ${message}`);
    },
    warn(message) {
      write('warn', `${stamp()} warning: ${message}`);
    },
    error(message) {
      write('error', `${stamp()} error: ${message}`);
    },
  };
}
