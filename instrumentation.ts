import type { Instrumentation } from 'next';

export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  const { logError } = await import('./lib/forgepilot/logger');
  logError('request.failed', error, {
    method: request.method,
    path: request.path,
    route: context.routePath,
    router: context.routerKind,
  });
};
