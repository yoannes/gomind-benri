import { Check, ChevronDown, ListFilter } from 'lucide-react';
import { useId } from 'react';

export function TaskStatusFilter({
  fieldLabel,
  options,
  selected,
  onChange,
}: {
  fieldLabel?: string;
  options: { value: string; label: string; count: number }[];
  selected: ReadonlySet<string>;
  onChange: (values: string[]) => void;
}) {
  const id = useId();
  const labels = options.filter(({ value }) => selected.has(value)).map(({ label }) => label);
  const all = fieldLabel ? 'All' : 'All statuses';
  const summary = labels.join(', ') || all;
  const count = fieldLabel ? selected.size : `${selected.size} statuses`;
  const prefix = fieldLabel ? `${fieldLabel} · ` : '';
  function toggle(value: string) {
    const next = new Set(selected);
    if (next.has(value)) next.delete(value);
    else next.add(value);
    onChange([...next]);
  }

  return (
    <>
      <button
        type="button"
        className={`btn btn-sm task-status-filter${selected.size ? ' active' : ''}`}
        popoverTarget={id}
        aria-label={`Filter tasks without a workspace by ${fieldLabel ?? 'status'} · ${summary}`}
        title={prefix + summary}
      >
        <ListFilter size={13} />
        <span>
          {prefix}
          {selected.size > 1 ? count : summary}
        </span>
        <ChevronDown size={12} />
      </button>
      <fieldset
        id={id}
        popover="auto"
        className="task-status-menu"
        aria-label={fieldLabel ?? 'Task statuses'}
      >
        <button
          type="button"
          popoverTarget={id}
          popoverTargetAction="hide"
          aria-pressed={!selected.size}
          onClick={() => onChange([])}
        >
          <Check size={13} /> {prefix}
          {all}
        </button>
        {options.map(({ value, label, count }) => (
          <label key={value}>
            <input type="checkbox" checked={selected.has(value)} onChange={() => toggle(value)} />
            <span>{label}</span>
            <span className="pill-count" aria-hidden="true">
              {count}
            </span>
          </label>
        ))}
      </fieldset>
    </>
  );
}
