import handler from 'vinext/server/app-router-entry';
import { handleWorldRequest, pollWorldJobs } from './worlds';

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob: https://worldlabs.ai https://*.worldlabs.ai https://storage.googleapis.com",
  "media-src 'self' blob:",
  "connect-src 'self' https://cdn.jsdelivr.net https://worldlabs.ai https://*.worldlabs.ai https://storage.googleapis.com",
  "worker-src 'self' blob:",
  "child-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'"
].join('; ');

function withSecurityHeaders(response: Response) {
  const headers = new Headers(response.headers);
  headers.set('x-content-type-options', 'nosniff');
  headers.set('referrer-policy', 'strict-origin-when-cross-origin');
  headers.set('content-security-policy', CSP);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

export default {
  async fetch(request: Request, env: Record<string, unknown> | undefined, ctx: ExecutionContext) {
    const worldResponse = await handleWorldRequest(request, env ?? {});
    if (worldResponse) return withSecurityHeaders(worldResponse);
    return withSecurityHeaders(await handler.fetch(request, env ?? {}, ctx));
  },
  async scheduled(_event: unknown, env: Record<string, unknown> | undefined, ctx: ExecutionContext) {
    ctx.waitUntil(pollWorldJobs(env ?? {}));
  }
};
