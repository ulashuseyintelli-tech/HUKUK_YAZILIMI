/**
 * Process policy for the original API, supplied by the host before module import.
 * A missing flag keeps existing deployments unchanged. Never infer a permission
 * to send data or write to a database from this flag.
 */
export function parseInteractiveOnly(value: string | undefined): boolean {
  if (value === undefined || value === '0') return false;
  if (value === '1') return true;
  throw new Error('INVALID_HUKUK_INTERACTIVE_ONLY');
}

export const INTERACTIVE_ONLY = parseInteractiveOnly(process.env.HUKUK_INTERACTIVE_ONLY);

// Every root registration (including nested feature modules) must agree.
export const SCHEDULE_OPTIONS = INTERACTIVE_ONLY
  ? Object.freeze({ cronJobs: false, intervals: false, timeouts: false })
  : undefined;
