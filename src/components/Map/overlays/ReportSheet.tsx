"use client";

import { useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { X, ShieldAlert, Check } from "lucide-react";
import { useMapContext } from "../MapProvider";

export const REPORT_REASONS = [
  { key: "harassment", label: "Harassment or threats" },
  { key: "spam", label: "Spam or advertising" },
  { key: "impersonation", label: "Fake profile or impersonation" },
  { key: "underage", label: "Looks underage" },
  { key: "inappropriate", label: "Inappropriate content" },
  { key: "other", label: "Something else" },
] as const;

export type ReportReason = (typeof REPORT_REASONS)[number]["key"];

/**
 * “Block / Report” used to be a single block button, so reports were never
 * actually submitted anywhere. This sheet files a real report with a reason and
 * optional note, and tells the user what happens next.
 */
export function ReportSheet({
  open,
  targetId,
  targetName,
  onClose,
}: {
  open: boolean;
  targetId?: string;
  targetName?: string;
  onClose: () => void;
}) {
  const { reportUser } = useMapContext();
  const [reason, setReason] = useState<ReportReason | null>(null);
  const [note, setNote] = useState("");
  const [sent, setSent] = useState(false);

  const close = () => {
    setReason(null);
    setNote("");
    setSent(false);
    onClose();
  };

  const submit = () => {
    if (!targetId || !reason) return;
    reportUser(targetId, reason, note.trim());
    setSent(true);
    setTimeout(close, 1400);
  };

  return (
    <AnimatePresence>
      {open && targetId && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          className="fixed inset-0 z-[1300] flex items-end justify-center bg-black/40 backdrop-blur-[2px] sm:items-center"
          onClick={(event) => {
            if (event.target === event.currentTarget) close();
          }}
        >
          <motion.div
            initial={{ y: "100%" }}
            animate={{ y: 0 }}
            exit={{ y: "100%" }}
            transition={{ type: "spring", stiffness: 320, damping: 34 }}
            className="w-full max-w-md overflow-hidden rounded-t-3xl bg-white pb-[env(safe-area-inset-bottom)] shadow-2xl sm:rounded-3xl"
            role="dialog"
            aria-labelledby="report-title"
          >
            <div className="flex items-center justify-between border-b border-zinc-100 px-5 py-4">
              <div className="flex items-center gap-2">
                <ShieldAlert size={16} className="text-rose-500" />
                <h2 id="report-title" className="text-sm font-black text-zinc-900">
                  Report {targetName ? `@${targetName}` : "this person"}
                </h2>
              </div>
              <button
                type="button"
                onClick={close}
                aria-label="Close report"
                className="rounded-full bg-zinc-100 p-2 text-zinc-500 hover:bg-zinc-200"
              >
                <X size={14} />
              </button>
            </div>

            {sent ? (
              <div className="flex flex-col items-center gap-3 px-6 py-10 text-center">
                <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-emerald-50 text-emerald-600">
                  <Check size={22} />
                </div>
                <p className="text-sm font-bold text-zinc-900">Report sent</p>
                <p className="max-w-[260px] text-[11px] font-medium leading-relaxed text-zinc-500">
                  Thanks — our team will review it. This person can’t tell that you reported them.
                </p>
              </div>
            ) : (
              <>
                <div className="max-h-[55vh] overflow-y-auto px-5 py-4">
                  <p className="mb-3 text-[11px] font-medium leading-relaxed text-zinc-500">
                    Reports are private. Blocking is separate and hides you from each other immediately.
                  </p>
                  <div className="flex flex-col gap-1.5">
                    {REPORT_REASONS.map((option) => (
                      <button
                        key={option.key}
                        type="button"
                        onClick={() => setReason(option.key)}
                        className={`flex items-center justify-between rounded-xl border px-3.5 py-3 text-left text-xs font-semibold transition-colors ${
                          reason === option.key
                            ? "border-zinc-900 bg-zinc-900 text-white"
                            : "border-zinc-200 bg-white text-zinc-700 hover:border-zinc-300"
                        }`}
                      >
                        {option.label}
                        {reason === option.key && <Check size={14} />}
                      </button>
                    ))}
                  </div>

                  <label className="mt-3 block">
                    <span className="mb-1 block text-[10px] font-bold uppercase tracking-wider text-zinc-400">
                      Details (optional)
                    </span>
                    <textarea
                      value={note}
                      onChange={(event) => setNote(event.target.value.slice(0, 500))}
                      rows={3}
                      placeholder="What happened?"
                      className="w-full resize-none rounded-xl border border-zinc-200 bg-zinc-50 px-3 py-2.5 text-xs text-zinc-900 placeholder-zinc-400 focus:border-zinc-400 focus:outline-none"
                    />
                  </label>
                </div>

                <div className="flex gap-2 border-t border-zinc-100 px-5 py-3">
                  <button
                    type="button"
                    onClick={close}
                    className="flex-1 rounded-xl bg-zinc-100 py-3 text-xs font-bold text-zinc-600 hover:bg-zinc-200"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={submit}
                    disabled={!reason}
                    className="flex-1 rounded-xl bg-rose-600 py-3 text-xs font-bold text-white transition-colors hover:bg-rose-700 disabled:opacity-40"
                  >
                    Submit report
                  </button>
                </div>
              </>
            )}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
