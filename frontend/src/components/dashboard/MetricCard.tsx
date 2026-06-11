import { cn } from "@/lib/utils";
import { LucideIcon } from "lucide-react";

interface MetricCardProps {
  label: string;
  value: string;
  icon: LucideIcon;
  variant?: "default" | "success" | "danger" | "primary";
  hint?: React.ReactNode;
  /** Optional small inline tag rendered next to `value` — used to surface
   *  attribution coverage (e.g. "78% atribuído") so the user knows when the
   *  big number includes revenue we couldn't tie back to a campaign. */
  badge?: { text: string; tone: "ok" | "warn" | "danger" };
}

const variantStyles: Record<NonNullable<MetricCardProps["variant"]>, string> = {
  default: "bg-card",
  primary: "bg-gradient-primary text-primary-foreground border-transparent shadow-glow",
  success: "bg-gradient-success text-success-foreground border-transparent",
  danger: "bg-gradient-danger text-danger-foreground border-transparent",
};

export function MetricCard({ label, value, icon: Icon, variant = "default", hint, badge }: MetricCardProps) {
  const isColored = variant !== "default";
  const badgeToneClass = badge && (
    badge.tone === "danger"
      ? (isColored ? "bg-white/25 text-white" : "bg-destructive/15 text-destructive")
      : badge.tone === "warn"
        ? (isColored ? "bg-white/20 text-white" : "bg-warning/15 text-warning")
        : (isColored ? "bg-white/15 text-white/90" : "bg-success/15 text-success")
  );
  return (
    <div
      className={cn(
        "relative overflow-hidden rounded-xl border border-border p-5 shadow-elegant transition-all hover:shadow-lifted animate-fade-in",
        variantStyles[variant],
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-1.5 min-w-0">
          <p
            className={cn(
              "text-xs font-medium uppercase tracking-wider",
              isColored ? "opacity-90" : "text-muted-foreground",
            )}
          >
            {label}
          </p>
          <div className="flex items-baseline gap-2 flex-wrap">
            <p className="text-2xl md:text-3xl font-bold tracking-tight truncate">{value}</p>
            {badge && (
              <span className={cn("text-[10px] font-semibold px-1.5 py-0.5 rounded-md whitespace-nowrap", badgeToneClass)}>
                {badge.text}
              </span>
            )}
          </div>
          {hint && (
            <p className={cn("text-xs", isColored ? "opacity-80" : "text-muted-foreground")}>{hint}</p>
          )}
        </div>
        <div
          className={cn(
            "flex h-11 w-11 shrink-0 items-center justify-center rounded-lg",
            isColored ? "bg-white/20" : "bg-accent text-accent-foreground",
          )}
        >
          <Icon className="h-5 w-5" />
        </div>
      </div>
    </div>
  );
}
