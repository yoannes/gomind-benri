export function TaskFieldLabel({ label }: { label?: string }) {
  return label ? <span className="task-field-label">{label} </span> : null;
}

export function TaskLabels({ label, labels }: { label?: string; labels: string[] }) {
  if (!labels.length) return null;
  return (
    <>
      <TaskFieldLabel label={label} />
      {labels.map((tag) => (
        <span key={tag} className="badge badge-gray">
          {tag}
        </span>
      ))}
    </>
  );
}
