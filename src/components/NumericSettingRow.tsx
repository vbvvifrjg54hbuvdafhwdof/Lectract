import React, { useEffect, useState } from 'react';
import { RotateCcw } from 'lucide-react';

interface NumericSettingRowProps {
  label: string;
  value: number;
  sliderMin: number;
  sliderMax: number;
  step: number;
  unit?: string;
  allowNegative?: boolean;
  originLabel: string;
  isOverridden: boolean;
  onChange: (next: number) => void;
  onReset: () => void;
}

export const NumericSettingRow: React.FC<NumericSettingRowProps> = ({
  label,
  value,
  sliderMin,
  sliderMax,
  step,
  unit = '',
  allowNegative = false,
  originLabel,
  isOverridden,
  onChange,
  onReset,
}) => {
  const [text, setText] = useState(String(value));

  useEffect(() => {
    setText(String(Number(value.toFixed(4))));
  }, [value]);

  const commitText = (raw: string) => {
    setText(raw);
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed === '-' || trimmed === '.') return;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) return;
    if (!allowNegative && parsed < 0) return;
    onChange(parsed);
  };

  const handleBlur = () => {
    const parsed = Number(text);
    if (!Number.isFinite(parsed) || (!allowNegative && parsed < 0)) {
      setText(String(Number(value.toFixed(4))));
    } else {
      setText(String(Number(parsed.toFixed(4))));
    }
  };

  const sliderVal = Math.max(sliderMin, Math.min(sliderMax, value));

  return (
    <div className="border-b border-[#E5E5DF] py-3.5 dark:border-[#252A34]">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-sm font-medium text-[#14171D] dark:text-[#E8EAF0]">{label}</div>
          <div className="mt-0.5 text-xs text-[#6B707B] dark:text-[#8E96A6]">
            反映元: {originLabel}
          </div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <input
            type="number"
            step="any"
            value={text}
            onChange={(e) => commitText(e.target.value)}
            onBlur={handleBlur}
            aria-label={label}
            className="w-20 rounded border border-[#D2D4D9] bg-white px-2 py-1 text-right text-sm tabular-nums text-[#14171D] focus:border-[#1F2A44] focus:outline-none dark:border-[#323846] dark:bg-[#12151B] dark:text-[#E8EAF0] dark:focus:border-[#6B8AFD]"
          />
          {unit && (
            <span className="w-6 text-xs text-[#6B707B] dark:text-[#8E96A6]">{unit}</span>
          )}
          <button
            type="button"
            disabled={!isOverridden}
            onClick={onReset}
            title="この項目をリセット"
            className="rounded p-1.5 text-[#5D6370] hover:bg-[#EFEFEA] disabled:opacity-30 dark:text-[#98A0B0] dark:hover:bg-[#232731]"
          >
            <RotateCcw className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
      <div className="mt-2.5 flex items-center gap-3">
        <span className="w-9 text-[11px] tabular-nums text-[#6B707B] dark:text-[#8E96A6]">
          {sliderMin}
        </span>
        <input
          type="range"
          min={sliderMin}
          max={sliderMax}
          step={step}
          value={sliderVal}
          onChange={(e) => onChange(Number(e.target.value))}
          className="h-1.5 flex-1 cursor-pointer accent-[#1F2A44] dark:accent-[#5A7BE0]"
        />
        <span className="w-9 text-right text-[11px] tabular-nums text-[#6B707B] dark:text-[#8E96A6]">
          {sliderMax}
        </span>
      </div>
    </div>
  );
};
