// ──────────────────────────────────────────────────────────────
// components/ExerciseInfoModal.tsx — Exercise briefing popover/modal
// ──────────────────────────────────────────────────────────────

import { useEffect } from 'react';
import type { ExerciseConfig } from '../types';

interface ExerciseInfoModalProps {
  exercise: ExerciseConfig;
  onClose: () => void;
}

export function ExerciseInfoModal({ exercise, onClose }: ExerciseInfoModalProps) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <div
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={`${exercise.name} instructions`}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 backdrop-blur-sm px-4"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700/70
                   rounded-2xl shadow-2xl p-6"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div
              className={`w-10 h-10 shrink-0 rounded-xl flex items-center justify-center text-lg ${
                exercise.profile === 'side'
                  ? 'bg-blue-100 dark:bg-blue-900/50 border border-blue-200 dark:border-blue-700/50 text-blue-600 dark:text-blue-400'
                  : 'bg-violet-100 dark:bg-violet-900/50 border border-violet-200 dark:border-violet-700/50 text-violet-600 dark:text-violet-400'
              }`}
            >
              {exercise.profile === 'side' ? '↔' : '⇅'}
            </div>
            <div>
              <span className="text-xs font-semibold uppercase tracking-wider text-emerald-600 dark:text-emerald-400">
                Setup &amp; Form Guide
              </span>
              <h3 className="text-slate-900 dark:text-white font-bold text-lg leading-tight">
                {exercise.name}
              </h3>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close instructions"
            className="w-8 h-8 rounded-full flex items-center justify-center
                       bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700
                       text-slate-500 dark:text-gray-400 hover:text-slate-800 dark:hover:text-white
                       transition-colors text-sm font-bold"
          >
            ✕
          </button>
        </div>

        <p className="text-slate-600 dark:text-gray-300 text-sm leading-relaxed mt-4">
          {exercise.description}
        </p>

        <div className="mt-5 grid grid-cols-1 gap-2.5">
          {[
            { icon: '📷', label: 'Camera', value: exercise.cameraOrientation },
            { icon: '🦴', label: 'Target Joint', value: exercise.targetJoint },
            { icon: '📐', label: 'ROM Thresholds', value: exercise.romThresholds },
          ].map(({ icon, label, value }) => (
            <div
              key={label}
              className="bg-slate-100 dark:bg-slate-800/70 border border-slate-200/70 dark:border-slate-700/50 rounded-xl p-3"
            >
              <div className="text-slate-400 dark:text-gray-500 text-xs font-medium mb-0.5">
                {icon} {label}
              </div>
              <div className="text-slate-800 dark:text-gray-100 text-sm font-semibold">
                {value}
              </div>
            </div>
          ))}
        </div>

        <button
          type="button"
          onClick={onClose}
          className="mt-5 w-full bg-emerald-700 hover:bg-emerald-600 text-white font-semibold
                     text-sm rounded-xl py-2.5 transition-colors"
        >
          Got it
        </button>
      </div>
    </div>
  );
}
