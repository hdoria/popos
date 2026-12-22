// What an operator's command said, for a failed test to show. The commands never say a secret, and this makes sure of it
// for one that failed in a way nobody foresaw: passwords, keys, links with codes and database URLs.
export const shown = (out: string): string =>
  `it said:\n${out
    .replace(/postgres:\/\/\S+/g, 'postgres://[hidden]')
    .replace(/AGE-SECRET-KEY-\S+/gi, '[hidden]')
    .replace(/([?&]code=)[^\s&]+/g, '$1[hidden]')
    .replace(/\bp_[\w-]{20,}/g, '[hidden]')
    .replace(/\b[0-9a-f]{64}\b/gi, '[64 hex digits]')}`
