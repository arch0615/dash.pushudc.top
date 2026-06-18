// Per-row Histórico button: opens a side Sheet with every recorded action
// for ONE campaign. Pulls from the same six log tables the global Histórico
// tab uses (automation_logs, campaign_funnel_logs, campaign_restart_flow,
// campaign_expansion_logs, campaign_migrations, placement_cleanup_logs) but
// filtered by campaign_id so the user only sees this campaign's timeline.
//
// Built per Julio's 2026-06-11 request — Lovable's UI has it but their
// source we have doesn't, so this is net-new functionality on our side.
//
// Fetch is lazy: queries fire only when the sheet opens. Closing the sheet
// keeps the data so reopening is instant.

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription,
} from "@/components/ui/sheet";
import { History, Loader2 } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { cn } from "@/lib/utils";

type Origin = "Automação" | "Funil" | "Restart" | "Geo" | "Migração" | "Cleanup";

interface Event {
  id: string;
  when: string;
  origin: Origin;
  action: string;
  status: string;
  details: string;
}

const ORIGIN_COLOR: Record<Origin, string> = {
  "Automação": "bg-emerald-100 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300",
  "Funil":     "bg-purple-100  text-purple-700  border-purple-200  dark:bg-purple-950/40  dark:text-purple-300",
  "Restart":   "bg-sky-100     text-sky-700     border-sky-200     dark:bg-sky-950/40     dark:text-sky-300",
  "Geo":       "bg-amber-100   text-amber-700   border-amber-200   dark:bg-amber-950/40   dark:text-amber-300",
  "Migração":  "bg-pink-100    text-pink-700    border-pink-200    dark:bg-pink-950/40    dark:text-pink-300",
  "Cleanup":   "bg-rose-100    text-rose-700    border-rose-200    dark:bg-rose-950/40    dark:text-rose-300",
};

const STATUS_COLOR: Record<string, string> = {
  active:    "bg-blue-500 text-white",
  "dry-run": "bg-violet-500 text-white",
  executed:  "bg-emerald-500 text-white",
  success:   "bg-emerald-500 text-white",
  failed:    "bg-red-500 text-white",
  paused:    "bg-amber-500 text-white",
  pending:   "bg-slate-400 text-white",
};

interface Props {
  campaignId: string;
  campaignName: string;
}

export function CampaignHistoryButton({ campaignId, campaignName }: Props) {
  const [open, setOpen] = useState(false);
  const [events, setEvents] = useState<Event[] | null>(null);
  const [loading, setLoading] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      // Six parallel queries — each table has its own shape; normalize after.
      // We pass campaign_id filters at the query level so the wire payload
      // stays small even for campaigns with thousands of historical events.
      const [
        { data: autoLogs },
        { data: funnelLogs },
        { data: restarts },
        { data: expansions },
        { data: migrations },
        { data: cleanups },
      ] = await Promise.all([
        supabase.from("automation_logs")
          .select("id, action, reason, decision, lifecycle_from, lifecycle_to, created_at")
          .eq("campaign_id", campaignId)
          .order("created_at", { ascending: false }).limit(500),
        supabase.from("campaign_funnel_logs" as any)
          .select("id, action, reason, status_from, status_to, roi_pct, delivery_rate, dry_run, created_at")
          .eq("campaign_id", campaignId)
          .order("created_at", { ascending: false }).limit(500),
        supabase.from("campaign_restart_flow" as any)
          .select("id, last_action, stage, status, notes, initial_budget, last_action_at")
          .eq("campaign_id", campaignId)
          .order("last_action_at", { ascending: false, nullsFirst: false }).limit(500),
        supabase.from("campaign_expansion_logs" as any)
          .select("id, action, status, country_code, country_name, roi_pct, cost_brl, revenue_brl, error, executed_at, created_at")
          .eq("original_campaign_id", campaignId)
          .order("created_at", { ascending: false }).limit(500),
        supabase.from("campaign_migrations")
          .select("id, destination_domain, status, error, created_at")
          .eq("source_campaign_id", campaignId)
          .order("created_at", { ascending: false }).limit(500),
        supabase.from("placement_cleanup_logs" as any)
          .select("id, placements_removed_count, roi_before, cost_before, executed_at")
          .eq("campaign_id", campaignId)
          .order("executed_at", { ascending: false }).limit(500),
      ]);

      const all: Event[] = [];

      for (const r of (autoLogs ?? []) as any[]) {
        const parts: string[] = [];
        if (r.reason) parts.push(r.reason);
        if (r.lifecycle_from && r.lifecycle_to && r.lifecycle_from !== r.lifecycle_to) {
          parts.push(`${r.lifecycle_from} → ${r.lifecycle_to}`);
        }
        all.push({
          id: `al:${r.id}`,
          when: r.created_at,
          origin: "Automação",
          action: r.action ?? "—",
          status: (r.decision || "executed").toLowerCase(),
          details: parts.join(" · ") || r.action || "—",
        });
      }

      for (const r of (funnelLogs ?? []) as any[]) {
        const bits: string[] = [];
        if (r.reason) bits.push(r.reason);
        if (r.status_from && r.status_to && r.status_from !== r.status_to) {
          bits.push(`${r.status_from} → ${r.status_to}`);
        }
        if (r.roi_pct != null) bits.push(`ROI ${Number(r.roi_pct).toFixed(1)}%`);
        if (r.delivery_rate != null) bits.push(`entrega ${Number(r.delivery_rate).toFixed(1)}%`);
        all.push({
          id: `fl:${r.id}`,
          when: r.created_at,
          origin: "Funil",
          action: r.action ?? "—",
          status: r.dry_run ? "dry-run" : "executed",
          details: bits.join(" · ") || "—",
        });
      }

      for (const r of (restarts ?? []) as any[]) {
        all.push({
          id: `rs:${r.id}`,
          when: r.last_action_at ?? "",
          origin: "Restart",
          action: r.last_action ?? r.stage ?? "—",
          status: r.status ?? "active",
          details: r.notes ?? `Stage: ${r.stage ?? "?"} · budget R$ ${Number(r.initial_budget ?? 0).toFixed(0)}/day`,
        });
      }

      for (const r of (expansions ?? []) as any[]) {
        const bits: string[] = [];
        if (r.country_name || r.country_code) bits.push(r.country_name ?? r.country_code);
        if (r.roi_pct != null) bits.push(`ROI ${Number(r.roi_pct).toFixed(1)}%`);
        if (r.cost_brl != null) bits.push(`custo R$ ${Number(r.cost_brl).toFixed(0)}`);
        if (r.error) bits.push(`erro: ${r.error.slice(0, 80)}`);
        all.push({
          id: `ex:${r.id}`,
          when: r.executed_at ?? r.created_at,
          origin: "Geo",
          action: r.action ?? "expand",
          status: r.status ?? "executed",
          details: bits.join(" · ") || "—",
        });
      }

      for (const r of (migrations ?? []) as any[]) {
        all.push({
          id: `mg:${r.id}`,
          when: r.created_at,
          origin: "Migração",
          action: "migrate",
          status: r.status ?? "pending",
          details: r.error
            ? `Falha: ${r.error.slice(0, 120)}`
            : `Migração → ${r.destination_domain ?? "destino"}`,
        });
      }

      for (const r of (cleanups ?? []) as any[]) {
        all.push({
          id: `cl:${r.id}`,
          when: r.executed_at,
          origin: "Cleanup",
          action: "cleanup",
          status: "executed",
          details: `Removidos ${r.placements_removed_count ?? 0} placement(s) · ROI antes ${
            r.roi_before != null ? `${Number(r.roi_before).toFixed(1)}%` : "—"
          } · custo antes R$ ${Number(r.cost_before ?? 0).toFixed(0)}`,
        });
      }

      all.sort((a, b) => {
        const ta = Date.parse(a.when || "") || 0;
        const tb = Date.parse(b.when || "") || 0;
        return tb - ta;
      });

      setEvents(all);
    } finally {
      setLoading(false);
    }
  };

  const onOpenChange = (next: boolean) => {
    setOpen(next);
    // Lazy load on first open; keep cached afterwards so repeat opens are instant.
    if (next && events === null) void load();
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <Button
        size="sm"
        variant="ghost"
        className="h-7 px-2 gap-1 text-xs"
        onClick={() => onOpenChange(true)}
        title="Ver histórico desta campanha"
      >
        <History className="h-3.5 w-3.5" />
        Histórico
      </Button>

      <SheetContent side="right" className="w-full sm:max-w-xl overflow-y-auto">
        <SheetHeader>
          <SheetTitle className="flex items-center gap-2">
            <History className="h-4 w-4" />
            Histórico da campanha
          </SheetTitle>
          <SheetDescription className="text-xs">
            <span className="font-medium text-foreground">{campaignName}</span>
            <span className="block font-mono text-[10px] text-muted-foreground mt-0.5">
              {campaignId}
            </span>
          </SheetDescription>
        </SheetHeader>

        <div className="mt-4">
          {loading ? (
            <div className="flex items-center justify-center py-12 gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              Carregando eventos…
            </div>
          ) : events === null ? null : events.length === 0 ? (
            <div className="text-center py-12 text-sm text-muted-foreground">
              Nenhum evento registrado para esta campanha ainda.
            </div>
          ) : (
            <div className="space-y-2">
              <div className="text-[11px] text-muted-foreground mb-2">
                {events.length} evento(s)
              </div>
              {events.map((e) => (
                <div key={e.id} className="rounded-md border border-border p-2.5 bg-card">
                  <div className="flex items-start justify-between gap-2 mb-1.5">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <Badge variant="outline" className={cn("text-[10px]", ORIGIN_COLOR[e.origin])}>
                        {e.origin}
                      </Badge>
                      <Badge variant="outline" className="text-[10px] font-mono">
                        {e.action}
                      </Badge>
                      <Badge className={cn("text-[10px]", STATUS_COLOR[e.status] ?? "bg-slate-500 text-white")}>
                        {e.status}
                      </Badge>
                    </div>
                    <span className="text-[10px] text-muted-foreground tabular-nums shrink-0">
                      {fmtWhen(e.when)}
                    </span>
                  </div>
                  <div className="text-[11px] text-muted-foreground">{e.details}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

function fmtWhen(iso: string) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("pt-BR", {
    day: "2-digit", month: "2-digit", year: "numeric",
    hour: "2-digit", minute: "2-digit",
  });
}
