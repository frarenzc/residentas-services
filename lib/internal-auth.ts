import crypto from 'crypto';
import type { NextRequest } from 'next/server';

// Shared bearer-token auth for internal Guest Services / finance endpoints.
// The token is compared with a timing-safe hash and is NEVER logged. This is
// the same scheme the InvoiceExpress worker route uses.

function getBearerToken(request: NextRequest): string | null {
  const authorization = request.headers.get('authorization') ?? '';
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

/** True when the request carries the expected GUEST_SERVICES_API_TOKEN. */
export function isInternalRequestAuthorized(request: NextRequest): boolean {
  const expectedToken = process.env.GUEST_SERVICES_API_TOKEN;
  const providedToken = getBearerToken(request);
  if (!expectedToken || !providedToken) return false;

  const expectedHash = crypto.createHash('sha256').update(expectedToken).digest();
  const providedHash = crypto.createHash('sha256').update(providedToken).digest();
  return crypto.timingSafeEqual(expectedHash, providedHash);
}
