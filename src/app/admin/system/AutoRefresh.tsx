"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";

// Re-reads the page's server data every few seconds so the process numbers update live.
export default function AutoRefresh({ seconds }: { seconds: number }) {
  const router = useRouter();
  const [live, setLive] = useState(true);

  useEffect(() => {
    if (!live) return;
    const id = setInterval(() => router.refresh(), seconds * 1000);
    return () => clearInterval(id);
  }, [live, seconds, router]);

  return (
    <button
      type="button"
      onClick={() => setLive((v) => !v)}
      aria-pressed={live}
      className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium transition hover:bg-slate-50 active:scale-[0.97]"
    >
      <span className={`h-2 w-2 rounded-full ${live ? "animate-pulse bg-emerald-500" : "bg-slate-300"}`} aria-hidden />
      {live ? `Live · every ${seconds} s` : "Paused"}
    </button>
  );
}
