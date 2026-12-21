import { useEffect, useRef, type ReactNode } from 'react';

interface Props {
  open: boolean;
  label: string;
  onClose?: () => void;
  className?: string;
  children: ReactNode;
}

/** 统一弹窗：焦点陷阱、Esc 关闭、初始焦点、关闭后焦点恢复 */
export default function Modal({ open, label, onClose, className, children }: Props) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const restoreRef = useRef<Element | null>(null);

  useEffect(() => {
    if (!open) return;
    restoreRef.current = document.activeElement;
    const box = boxRef.current;
    const focusables = () =>
      box
        ? [...box.querySelectorAll<HTMLElement>(
            'button, input, select, textarea, a[href], [tabindex]:not([tabindex="-1"])',
          )].filter((el) => !el.hasAttribute('disabled'))
        : [];
    const first = box?.querySelector<HTMLElement>('input') ?? focusables()[0];
    first?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && onClose) {
        e.preventDefault();
        onClose();
      } else if (e.key === 'Tab') {
        const els = focusables();
        if (els.length === 0) return;
        const firstEl = els[0]!;
        const lastEl = els[els.length - 1]!;
        if (e.shiftKey && document.activeElement === firstEl) {
          e.preventDefault();
          lastEl.focus();
        } else if (!e.shiftKey && document.activeElement === lastEl) {
          e.preventDefault();
          firstEl.focus();
        }
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      if (restoreRef.current instanceof HTMLElement) restoreRef.current.focus();
    };
  }, [open, onClose]);

  if (!open) return null;
  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={label}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose?.();
      }}
    >
      <div className={`modal ${className ?? ''}`} ref={boxRef}>
        {children}
      </div>
    </div>
  );
}
