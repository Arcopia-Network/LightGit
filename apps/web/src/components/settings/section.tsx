import type { ReactNode } from 'react';

export function Section({ title, description, children, danger, actions }: { title: string; description?: ReactNode; children: ReactNode; danger?: boolean; actions?: ReactNode }) {
  return (
    <section className={`overflow-hidden rounded-2xl border bg-surface ${danger ? 'border-danger/50' : 'border-separator'}`}>
      <header className={`flex flex-wrap items-center gap-2 border-b px-5 py-3 ${danger ? 'border-danger/40 bg-danger/5' : 'border-separator'}`}>
        <div className="flex-1">
          <h2 className={`font-semibold ${danger ? 'text-danger' : ''}`}>{title}</h2>
          {description ? <p className="text-sm text-muted">{description}</p> : null}
        </div>
        {actions}
      </header>
      <div className="p-5">{children}</div>
    </section>
  );
}
