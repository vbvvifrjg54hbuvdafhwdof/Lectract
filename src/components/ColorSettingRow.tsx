import React, { useEffect, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { normalizeHexColor } from '../engine/displaySettings';

interface ColorSettingRowProps {
  label: string;
  value: string;
  swatches: string[];
  originLabel: string;
  isOverridden: boolean;
  onChange: (hex: string) => void;
  onReset: () => void;
}

function hexToRgb(hex: string): [number, number, number] {
  const norm = normalizeHexColor(hex, '#000000').slice(1);
  return [
    parseInt(norm.slice(0, 2), 16),
    parseInt(norm.slice(2, 4), 16),
    parseInt(norm.slice(4, 6), 16),
  ];
}

function rgbToHex(r: number, g: number, b: number): string {
  const toH = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return `#${toH(r)}${toH(g)}${toH(b)}`.toUpperCase();
}

export const ColorSettingRow: React.FC<ColorSettingRowProps> = ({
  label,
  value,
  swatches,
  originLabel,
  isOverridden,
  onChange,
  onReset,
}) => {
  const [hexInput, setHexInput] = useState(value.toUpperCase());
  const [showRgb, setShowRgb] = useState(false);

  useEffect(() => {
    setHexInput(normalizeHexColor(value, '#000000'));
  }, [value]);

  const normalized = normalizeHexColor(value, '#000000');
  const [r, g, b] = hexToRgb(normalized);

  const handleHexChange = (raw: string) => {
    setHexInput(raw);
    if (/^#?[0-9a-fA-F]{6}$/.test(raw.trim())) {
      onChange(normalizeHexColor(raw, normalized));
    }
  };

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
            type="color"
            value={normalized}
            onChange={(e) => onChange(e.target.value.toUpperCase())}
            aria-label={`${label} カラーピッカー`}
            className="h-8 w-8 cursor-pointer rounded border border-[#D2D4D9] bg-transparent p-0.5 dark:border-[#323846]"
          />
          <input
            type="text"
            value={hexInput}
            onChange={(e) => handleHexChange(e.target.value)}
            onBlur={() => setHexInput(normalized)}
            className="w-24 rounded border border-[#D2D4D9] bg-white px-2 py-1 font-mono text-xs uppercase text-[#14171D] focus:border-[#1F2A44] focus:outline-none dark:border-[#323846] dark:bg-[#12151B] dark:text-[#E8EAF0]"
          />
          <button
            type="button"
            onClick={() => setShowRgb((s) => !s)}
            className="whitespace-nowrap shrink-0 rounded border border-[#D2D4D9] px-2 py-1 text-xs text-[#4A4F5A] hover:bg-[#EFEFEA] dark:border-[#323846] dark:text-[#B5BDCB] dark:hover:bg-[#232731]"
          >
            RGB
          </button>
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

      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        {swatches.map((sw) => {
          const active = sw.toUpperCase() === normalized;
          return (
            <button
              key={sw}
              type="button"
              onClick={() => onChange(sw.toUpperCase())}
              title={sw}
              className={`h-6 w-6 rounded-sm border ${
                active
                  ? 'border-[#1F2A44] ring-1 ring-[#1F2A44] dark:border-[#7B9BFF] dark:ring-[#7B9BFF]'
                  : 'border-[#C8CAD0] dark:border-[#3A4150]'
              }`}
              style={{ backgroundColor: sw }}
            />
          );
        })}
      </div>

      {showRgb && (
        <div className="mt-3 space-y-2 rounded border border-[#E5E5DF] bg-[#F8F8F5] p-2.5 dark:border-[#252A34] dark:bg-[#14171E]">
          {[
            { ch: 'R', val: r, set: (v: number) => onChange(rgbToHex(v, g, b)) },
            { ch: 'G', val: g, set: (v: number) => onChange(rgbToHex(r, v, b)) },
            { ch: 'B', val: b, set: (v: number) => onChange(rgbToHex(r, g, v)) },
          ].map((row) => (
            <div key={row.ch} className="flex items-center gap-2">
              <span className="w-4 font-mono text-xs text-[#4A4F5A] dark:text-[#9EA6B8]">{row.ch}</span>
              <input
                type="range"
                min={0}
                max={255}
                value={row.val}
                onChange={(e) => row.set(Number(e.target.value))}
                className="h-1.5 flex-1 accent-[#1F2A44] dark:accent-[#5A7BE0]"
              />
              <span className="w-8 text-right font-mono text-xs tabular-nums text-[#4A4F5A] dark:text-[#9EA6B8]">
                {row.val}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
