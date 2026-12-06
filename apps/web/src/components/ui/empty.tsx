import { EmptyState } from '@heroui/react';
import type { ReactNode } from 'react';
import { FadeIn } from './motion';

/** Empty state: icon, title, optional description and actions */
export function Empty({ icon, title, description, children, className }: { icon?: ReactNode; title: string; description?: ReactNode; children?: ReactNode; className?: string }) {
  return (
    <FadeIn>
      <EmptyState className={`flex flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-separator px-6 py-14 text-center ${className ?? ''}`}>
        {icon ? <div className="flex size-12 items-center justify-center rounded-2xl bg-default text-muted [&>svg]:size-6">{icon}</div> : null}
        <h3 className="text-base font-semibold">{title}</h3>
        {description ? <div className="max-w-md text-sm text-muted">{description}</div> : null}
        {children ? <div className="mt-2 flex flex-wrap items-center justify-center gap-2">{children}</div> : null}
      </EmptyState>
    </FadeIn>
  );
}
