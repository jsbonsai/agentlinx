import clsx from "clsx";
import { Check, Copy } from "lucide-react";
import { type ButtonHTMLAttributes, type ReactNode, useState } from "react";
import { toast } from "sonner";

export function Button({
  tone = "plain",
  size = "md",
  className,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { tone?: "plain" | "signal" | "stop" | "ghost"; size?: "sm" | "md" }) {
  return (
    <button
      {...props}
      className={clsx(
        "inline-flex items-center justify-center gap-2 rounded-md border font-medium whitespace-nowrap transition-colors duration-150 disabled:opacity-40 disabled:pointer-events-none",
        size === "sm" ? "h-7 px-2.5 text-xs" : "h-9 px-3.5 text-[13px]",
        tone === "signal" && "border-signal bg-signal text-signal-ink hover:brightness-110",
        tone === "plain" && "border-line-strong bg-ink-2 text-paper hover:border-paper-3",
        tone === "stop" && "border-stop/40 bg-stop-dim text-stop hover:border-stop",
        tone === "ghost" && "border-transparent text-paper-2 hover:bg-ink-2 hover:text-paper",
        className,
      )}
    />
  );
}

export function Chip({ tone = "quiet", children }: { tone?: "quiet" | "signal" | "hold" | "stop"; children: ReactNode }) {
  return (
    <span
      className={clsx(
        "inline-flex h-5 items-center gap-1.5 rounded-full border px-2 font-mono text-[10.5px] tracking-wide uppercase",
        tone === "quiet" && "border-line-strong text-paper-3",
        tone === "signal" && "border-signal-line bg-signal-dim text-signal",
        tone === "hold" && "border-hold/40 bg-hold-dim text-hold",
        tone === "stop" && "border-stop/40 bg-stop-dim text-stop",
      )}
    >
      {children}
    </span>
  );
}

export function Panel({ title, aside, children, className }: { title: string; aside?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={clsx("flex min-h-0 flex-col border-t border-line-strong pt-4", className)}>
      <header className="mb-3 flex items-baseline justify-between gap-3">
        <h2 className="eyebrow">{title}</h2>
        {aside}
      </header>
      {children}
    </section>
  );
}

export async function copyText(text: string, what = "Copied"): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast(what);
  } catch {
    toast.error("Could not reach the clipboard. Select the text and copy it by hand.");
  }
}

/** A command the user is meant to paste somewhere: mono, selectable, one click to copy. */
export function CopyLine({ text, label, secret = false }: { text: string; label?: string; secret?: boolean }) {
  const [done, setDone] = useState(false);
  return (
    <div className="group relative rounded-md border border-line-strong bg-ink-0">
      <pre className={clsx("scroll-quiet overflow-x-auto px-3.5 py-3 pr-12 font-mono text-xs leading-relaxed text-paper-2", secret && "break-all whitespace-pre-wrap")}>
        <span className="text-signal select-none">$ </span>
        {text}
      </pre>
      <button
        aria-label={label ? `Copy ${label}` : "Copy"}
        onClick={async () => {
          await copyText(text, label ? `${label} copied` : "Copied");
          setDone(true);
          setTimeout(() => setDone(false), 1400);
        }}
        className="absolute top-2 right-2 grid size-7 place-items-center rounded-sm border border-line-strong bg-ink-2 text-paper-2 hover:border-paper-3 hover:text-paper"
      >
        {done ? <Check size={13} className="text-signal" /> : <Copy size={13} />}
      </button>
    </div>
  );
}

export function ago(at: number, now: number): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 5) return "now";
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86_400)}d`;
}
