"use client";

export function MetricWidget({
  label,
  value,
  sublabel,
}: {
  label: string;
  value: string;
  sublabel?: string;
}): React.ReactElement {
  return (
    <div className="min-w-0 px-2 sm:px-4">
      <div className="text-xs text-bone-300">{label}</div>
      <div className="mt-3 font-semibold tabular-nums tracking-tight break-words text-xl sm:text-[28px] leading-none text-bone-900">
        {value}
      </div>
      {sublabel !== undefined ? <div className="mt-2 text-xs text-bone-500">{sublabel}</div> : null}
    </div>
  );
}
