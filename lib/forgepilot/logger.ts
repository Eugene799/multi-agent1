type Level = 'info' | 'warn' | 'error';

function emit(level: Level, event: string, fields: Record<string, unknown>) {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    event,
    ...fields,
  });
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

export function logInfo(event: string, fields: Record<string, unknown> = {}) {
  emit('info', event, fields);
}

export function logWarn(event: string, fields: Record<string, unknown> = {}) {
  emit('warn', event, fields);
}

export function logError(event: string, error: unknown, fields: Record<string, unknown> = {}) {
  const err = error instanceof Error ? error : new Error(String(error));
  emit('error', event, {
    ...fields,
    error: { name: err.name, message: err.message, stack: err.stack },
  });
}
