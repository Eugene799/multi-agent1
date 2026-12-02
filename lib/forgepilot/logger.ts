type Level = 'info' | 'warn' | 'error';

export interface ErrorSample {
  at: string;
  event: string;
  message: string;
  fields: Record<string, unknown>;
}

export interface ErrorRegistry {
  total: number;
  byEvent: Record<string, number>;
  recent: ErrorSample[];
  since: string;
}

const MAX_RECENT_ERRORS = 20;

const globalForLogs = globalThis as unknown as {
  __forgepilotErrors?: ErrorRegistry;
};

function registry(): ErrorRegistry {
  if (!globalForLogs.__forgepilotErrors) {
    globalForLogs.__forgepilotErrors = {
      total: 0,
      byEvent: {},
      recent: [],
      since: new Date().toISOString(),
    };
  }
  return globalForLogs.__forgepilotErrors;
}

function report(level: Level, event: string, fields: Record<string, unknown>) {
  const url = process.env.ERROR_REPORT_URL;
  if (!url) return;
  void fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ service: 'forgepilot', level, event, ...fields }),
  }).catch(() => undefined);
}

function emit(level: Level, event: string, fields: Record<string, unknown>) {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    event,
    ...fields,
  });
  if (level === 'error') {
    console.error(line);
    report(level, event, fields);
  } else if (level === 'warn') {
    console.warn(line);
    report(level, event, fields);
  } else {
    console.log(line);
  }
}

export function logInfo(event: string, fields: Record<string, unknown> = {}) {
  emit('info', event, fields);
}

export function logWarn(event: string, fields: Record<string, unknown> = {}) {
  emit('warn', event, fields);
}

export function logError(event: string, error: unknown, fields: Record<string, unknown> = {}) {
  const err = error instanceof Error ? error : new Error(String(error));
  const entry: ErrorSample = {
    at: new Date().toISOString(),
    event,
    message: err.message,
    fields: { ...fields, name: err.name },
  };

  const reg = registry();
  reg.total += 1;
  reg.byEvent[event] = (reg.byEvent[event] ?? 0) + 1;
  reg.recent.push(entry);
  if (reg.recent.length > MAX_RECENT_ERRORS) {
    reg.recent.splice(0, reg.recent.length - MAX_RECENT_ERRORS);
  }

  emit('error', event, {
    ...fields,
    error: { name: err.name, message: err.message, stack: err.stack },
  });
}

export function errorSummary(): ErrorRegistry {
  const reg = registry();
  return {
    total: reg.total,
    byEvent: { ...reg.byEvent },
    recent: reg.recent.slice(),
    since: reg.since,
  };
}
