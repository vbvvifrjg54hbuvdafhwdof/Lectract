import React from 'react';

interface ToastProps {
  message: string | null;
}

export const Toast: React.FC<ToastProps> = ({ message }) => {
  if (!message) return null;
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-6 z-50 flex justify-center px-4">
      <div className="max-w-md rounded border border-[#2C313C] bg-[#14171D] px-4 py-2.5 text-sm text-white shadow-md dark:border-[#3F4655] dark:bg-[#232833]">
        {message}
      </div>
    </div>
  );
};
