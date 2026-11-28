// src/server/catalog/http/errorResponse.ts
//
// The one mapping from a CatalogError to an HTTP answer. The envelope is the
// API's usual `{ error: { code, message, ...details } }` (src/lib/api/respond.ts),
// the code the domain code in lower case. Status by kind of refusal:
//
//   404  the thing does not exist FOR THIS COMPANY (another company's id reads
//        exactly like an unknown one, never 403), or a site that is not the
//        company's
//   409  a duplicate (handle, SKU, barcode, option, collection handle), stock
//        that open orders have reserved, or the image limit
//   413  an image over 2 MB; 415 not a PNG, JPEG or WebP
//   422  the input cannot be stored as sent (a field's problem, a shape the
//        product cannot take, stock on a variant that cannot hold it)

import { jsonError } from '@/lib/api/respond';

import { isCatalogError, type CatalogErrorCode } from '../errors';

const STATUS: Record<CatalogErrorCode, number> = {
  INVALID_INPUT: 422,
  NOT_FOUND: 404,
  DUPLICATE_HANDLE: 409,
  DUPLICATE_SKU: 409,
  DUPLICATE_BARCODE: 409,
  DUPLICATE_OPTION: 409,
  DUPLICATE_COLLECTION: 409,
  SHAPE: 422,
  KIND_LOCKED: 422,
  STOCK_NOT_TRACKED: 422,
  SKU_REQUIRED: 422,
  STOCK_BELOW_RESERVED: 409,
  IMAGE_TOO_LARGE: 413,
  UNSUPPORTED_IMAGE_TYPE: 415,
  IMAGE_INVALID: 422,
  IMAGE_LIMIT: 409,
  UNKNOWN_SITE: 404,
  WRONG_SITE: 409,
  SITE_OWNED: 409,
  IDEMPOTENCY_KEY_REUSED: 409,
};

const MESSAGES: Partial<Record<CatalogErrorCode, string>> = {
  NOT_FOUND: 'not found for this company; it may have been removed (reload the list)',
  UNKNOWN_SITE: 'this site is not one of the company’s sites; it may have been deleted (reload the page)',
  WRONG_SITE: 'a collection holds only products of its own site’s catalogue (nothing was saved)',
  SITE_OWNED: 'this product belongs to one site’s catalogue; showing it on other sites applies only to products the whole company shares (nothing was saved)',
  INVALID_INPUT: 'some fields cannot be saved as entered; nothing was saved',
  DUPLICATE_HANDLE: 'another product of this company uses this URL handle; choose another one (nothing was saved)',
  DUPLICATE_SKU: 'another variant uses this SKU; SKUs are unique across the organisation (nothing was saved)',
  DUPLICATE_BARCODE: 'another variant uses this barcode (nothing was saved)',
  DUPLICATE_OPTION: 'two options, or two values of one option, have the same name (nothing was saved)',
  DUPLICATE_COLLECTION: 'another live collection of this company uses this URL handle (nothing was saved)',
};

/** A CatalogError as its lower-case code, sentence, HTTP status and details; null for anything else. */
export function catalogErrorBody(err: unknown): { code: string; message: string; status: number; details: Record<string, unknown> } | null {
  if (!isCatalogError(err)) return null;
  const details: Record<string, unknown> = { ...(err.details ?? {}) };
  // A single field's own sentence is the most useful message.
  const issues = details.issues as Array<{ path: string; message: string }> | undefined;
  const message = issues && issues.length === 1 ? issues[0].message : (MESSAGES[err.code] ?? err.message);
  return { code: err.code.toLowerCase(), message, status: STATUS[err.code] ?? 500, details };
}

/** The HTTP answer for a CatalogError, or null for anything else (the caller logs and answers 500). */
export function catalogErrorResponse(err: unknown): Response | null {
  const body = catalogErrorBody(err);
  return body ? jsonError(body.code, body.message, body.status, body.details) : null;
}
