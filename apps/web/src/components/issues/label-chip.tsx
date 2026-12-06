/** Colored label pill with readable text contrast; scoped labels ("kind/bug") are split */
export function LabelChip({ label, size = 'sm' }: { label: { name: string; color: string; description?: string }; size?: 'sm' | 'md' }) {
  const hex = /^#?([0-9a-f]{6})$/i.exec(label.color)?.[1] ?? '6366f1';
  const r = parseInt(hex.slice(0, 2), 16);
  const g = parseInt(hex.slice(2, 4), 16);
  const b = parseInt(hex.slice(4, 6), 16);
  const light = (r * 299 + g * 587 + b * 114) / 1000 > 150;
  const slash = label.name.indexOf('/');
  const scope = slash > 0 ? label.name.slice(0, slash) : null;
  const name = scope ? label.name.slice(slash + 1) : label.name;
  const pad = size === 'sm' ? 'px-2 py-0.5 text-[11px]' : 'px-2.5 py-1 text-xs';
  return (
    <span className={`inline-flex items-center overflow-hidden rounded-full font-semibold leading-none ${scope ? 'border' : ''}`} style={{ borderColor: `#${hex}` }} title={label.description || label.name} data-testid="label-chip">
      {scope ? <span className={`${pad} text-foreground`}>{scope}</span> : null}
      <span className={pad} style={{ backgroundColor: `#${hex}`, color: light ? '#1f2328' : '#ffffff' }}>
        {name}
      </span>
    </span>
  );
}
