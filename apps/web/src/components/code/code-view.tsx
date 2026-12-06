'use client';

import { useEffect, useState } from 'react';

/**
 * Line-numbered code view. `lines` is pre-highlighted HTML (Shiki dual theme,
 * produced by the API's highlighter and therefore already escaped).
 * Line numbers are anchors (#L12, #L12-L20); shift-click selects a range.
 */
export function CodeView({ lines, className }: { lines: string[]; className?: string }) {
  const [range, setRange] = useState<[number, number] | null>(null);

  useEffect(() => {
    const parse = () => {
      const m = /^#L(\d+)(?:-L(\d+))?$/.exec(window.location.hash);
      if (!m) return setRange(null);
      const a = Number(m[1]);
      const b = m[2] ? Number(m[2]) : a;
      setRange([Math.min(a, b), Math.max(a, b)]);
      document.getElementById(`L${Math.min(a, b)}`)?.scrollIntoView({ block: 'center' });
    };
    parse();
    window.addEventListener('hashchange', parse);
    return () => window.removeEventListener('hashchange', parse);
  }, []);

  const onLine = (n: number, shift: boolean) => {
    const next: [number, number] = shift && range ? [Math.min(range[0], n), Math.max(range[0], n)] : [n, n];
    setRange(next);
    history.replaceState(null, '', next[0] === next[1] ? `#L${next[0]}` : `#L${next[0]}-L${next[1]}`);
  };

  return (
    <div className={`overflow-x-auto ${className ?? ''}`}>
      <table className="code-table hl" data-testid="code-view">
        <tbody>
          {lines.map((html, i) => {
            const n = i + 1;
            const selected = range ? n >= range[0] && n <= range[1] : false;
            return (
              <tr key={n} id={`L${n}`} className={selected ? 'is-selected' : undefined}>
                <td className="ln">
                  <a
                    href={`#L${n}`}
                    onClick={(e) => {
                      e.preventDefault();
                      onLine(n, e.shiftKey);
                    }}
                  >
                    {n}
                  </a>
                </td>
                <td className="code" dangerouslySetInnerHTML={{ __html: html || ' ' }} />
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
