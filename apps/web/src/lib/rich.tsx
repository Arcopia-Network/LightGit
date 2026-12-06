import { Fragment, type ReactNode } from 'react';

/**
 * Render a translated message whose `{placeholders}` must become React
 * elements (links, code, relative times). Pass the message through the
 * translator with sentinel strings, then swap the sentinels for nodes:
 *
 *   rich(t, 'mergedBy', { user: <b>x</b>, count: 3 })
 *
 * Numbers / strings are formatted by ICU (plurals keep working); ReactNode
 * values are substituted after formatting.
 */
// Any next-intl translator; typed loosely because keys are checked at the call site's namespace
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function rich(t: any, key: string, values: Record<string, ReactNode | string | number>): ReactNode {
  const nodes = new Map<string, ReactNode>();
  const icuValues: Record<string, string | number> = {};
  let i = 0;
  for (const [k, v] of Object.entries(values)) {
    if (typeof v === 'string' || typeof v === 'number') icuValues[k] = v;
    else {
      const token = `\u0000${i}\u0000`;
      i += 1;
      nodes.set(token, v);
      icuValues[k] = token;
    }
  }
  const text = (t as (k: string, v: Record<string, string | number>) => string)(key, icuValues);
  if (nodes.size === 0) return text;
  const parts = text.split(/(\u0000\d+\u0000)/);
  return parts.map((part, idx) => (nodes.has(part) ? <Fragment key={idx}>{nodes.get(part)}</Fragment> : part));
}
