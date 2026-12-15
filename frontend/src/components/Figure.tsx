export function Figure({
  label,
  value,
  title,
}: {
  label: string;
  value: string;
  title?: string;
}) {
  return (
    <div className="figure" title={title}>
      <span className="figure-label">{label}</span>
      <span className="figure-value num">{value}</span>
    </div>
  );
}
