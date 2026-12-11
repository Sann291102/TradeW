import { HttpException } from '@nestjs/common';

/**
 * For `withEdge` around the paper OMS: an HttpException below 500 is the OMS
 * answering "no" (margin, lot size, venue closed, halted) — a working link
 * carrying a refusal. Anything else (a 5xx, a database error, a bug) is the
 * link failing.
 */
export function omsLinkFailure(err: unknown): boolean {
  return !(err instanceof HttpException && err.getStatus() < 500);
}
