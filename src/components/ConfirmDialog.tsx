import React from 'react';

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export const ConfirmDialog: React.FC<ConfirmDialogProps> = ({
  open,
  title,
  message,
  confirmLabel = '実行',
  cancelLabel = 'キャンセル',
  destructive = false,
  onConfirm,
  onCancel,
}) => {
  if (!open) return null;
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      role="dialog"
      aria-modal="true"
      onClick={onCancel}
    >
      <div
        className="w-full max-w-sm rounded border border-[#D8D8D2] bg-white p-5 shadow-lg dark:border-[#2C313C] dark:bg-[#181B22]"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="text-base font-semibold text-[#14171D] dark:text-[#E8EAF0]">{title}</h3>
        <p className="mt-2 whitespace-pre-line text-sm leading-relaxed text-[#4A4F5A] dark:text-[#A8B0C0]">
          {message}
        </p>
        <div className="mt-5 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="whitespace-nowrap shrink-0 rounded border border-[#D2D4D9] px-3.5 py-2 text-sm text-[#32363F] hover:bg-[#F2F2EE] dark:border-[#323846] dark:text-[#CFD4DE] dark:hover:bg-[#232731]"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className={`whitespace-nowrap shrink-0 rounded px-3.5 py-2 text-sm font-medium text-white ${
              destructive
                ? 'bg-[#B42318] hover:bg-[#912018]'
                : 'bg-[#1F2A44] hover:bg-[#161F33] dark:bg-[#3A518C] dark:hover:bg-[#4661A6]'
            }`}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
};
