import { CircleCheckFill, CircleXmarkFill, CircleStopFill, Clock, CircleDashed, ArrowRotateRight } from '@gravity-ui/icons';
import { useTranslations } from 'next-intl';

const KNOWN = ['queued', 'blocked', 'in_progress', 'success', 'failure', 'cancelled', 'skipped', 'timed_out', 'pending', 'error', 'waiting'] as const;
type Known = (typeof KNOWN)[number];

/** Icon for a CI / run / job / step / delivery status, labelled for assistive technology */
export function StatusIcon({ status, className = 'size-4' }: { status: string; className?: string }) {
  const t = useTranslations('actions.statusLabels');
  const label = t((KNOWN as readonly string[]).includes(status) ? (status as Known) : 'unknown');
  const props = { 'aria-label': label, role: 'img', 'data-status': status } as const;
  switch (status) {
    case 'success':
      return <CircleCheckFill className={`${className} text-success`} {...props} />;
    case 'failure':
    case 'error':
    case 'timed_out':
      return <CircleXmarkFill className={`${className} text-danger`} {...props} />;
    case 'cancelled':
      return <CircleStopFill className={`${className} text-muted`} {...props} />;
    case 'skipped':
      return <CircleDashed className={`${className} text-muted`} {...props} />;
    case 'in_progress':
    case 'pending':
      return <ArrowRotateRight className={`${className} animate-spin text-warning [animation-duration:2s]`} {...props} />;
    default:
      return <Clock className={`${className} text-warning`} {...props} />;
  }
}
