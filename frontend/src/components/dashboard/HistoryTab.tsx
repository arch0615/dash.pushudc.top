// Histórico unificado — table of every action recorded by the engines.
// Six source tables get normalized into a single shape, sorted by timestamp:
//   automation_logs         → origin = "Automação"
//   campaign_funnel_logs    → origin = "Funil"
//   campaign_restart_flow   → origin = "Restart"
//   campaign_expansion_logs → origin = "Geo"
//   campaign_migrations     → origin = "Migração"
//   placement_cleanup_logs  → origin = "Cleanup"
//
// Filter chip ("Todas as origens (N)") + search-as-you-type over campaign,
// action, reason. Pagination is "render first 200, then 'load more'".
import { useEffect, useMemo, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { History, RefreshCw, Loader2, Search } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { cn } from "@/lib/utils";

type Origin = "Automação" | "Funil" | "Restart" | "Geo" | "Migração" | "Cleanup";

interface Event {
  id: string;
  when: string;            // ISO timestamp
  origin: Origin;
  action: string;
  status: string;          // active | dry-run | executed | failed | …
  campaign_id: string;
  campaign_name: string | null;
  details: string;
}

const ORIGIN_COLOR: Record<Origin, string> = {
  "Automação":   "bg-emerald-100 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300",
  "Funil":       "bg-purple-100  text-purple-700  border-purple-200  dark:bg-purple-950/40  dark:text-purple-300",
  "Restart":     "bg-sky-100     text-sky-700     border-sky-200     dark:bg-sky-950/40     dark:text-sky-300",
  "Geo":         "bg-amber-100   text-amber-700   border-amber-200   dark:bg-amber-950/40   dark:text-amber-300",
  "Migração":    "bg-pink-100    text-pink-700    border-pink-200    dark:bg-pink-950/40    dark:text-pink-300",
  "Cleanup":     "bg-rose-100    text-rose-700    border-rose-200    dark:bg-rose-950/40    dark:text-rose-300",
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

// Pull one page per source. PostgREST cap is 1000 — should be enough for a
// dashboard view; "load more" can re-issue with offsets later if needed.
const PAGE_PER_SOURCE = 2000;

export function HistoryTab() {
  const [events, setEvents] = useState<Event[]>([]);
  const [loading, setLoading] = useState(false);
  const [origin, setOrigin] = useState<"all" | Origin>("all");
  const [search, setSearch] = useState("");
  const [visible, setVisible] = useState(200);

  const load = async () => {
    setLoading(true);
    setVisible(200);
    try {
      // Six parallel queries — each table has its own shape, normalized after.
      const [
        { data: autoLogs },
        { data: funnelLogs },
        { data: restarts },
        { data: expansions },
        { data: migrations },
        { data: cleanups },
        { data: campaigns },
      ] = await Promise.all([
        supabase.from("automation_logs")
          .select("id, campaign_id, action, reason, decision, lifecycle_from, lifecycle_to, created_at")
          .order("created_at", { ascending: false }).limit(PAGE_PER_SOURCE),
        supabase.from("campaign_funnel_logs" as any)
          .select("id, campaign_id, campaign_name, action, reason, status_from, status_to, roi_pct, delivery_rate, dry_run, created_at")
          .order("created_at", { ascending: false }).limit(PAGE_PER_SOURCE),
        supabase.from("campaign_restart_flow" as any)
          .select("id, campaign_id, last_action, stage, status, notes, initial_budget, last_action_at")
          .order("last_action_at", { ascending: false, nullsFirst: false }).limit(PAGE_PER_SOURCE),
        supabase.from("campaign_expansion_logs" as any)
          .select("id, original_campaign_id, original_campaign_name, action, status, country_code, country_name, roi_pct, cost_brl, revenue_brl, error, executed_at, created_at")
          .order("created_at", { ascending: false }).limit(PAGE_PER_SOURCE),
        supabase.from("campaign_migrations")
          .select("id, source_campaign_id, source_campaign_name, destination_domain, status, error, created_at")
          .order("created_at", { ascending: false }).limit(PAGE_PER_SOURCE),
        supabase.from("placement_cleanup_logs" as any)
          .select("id, campaign_id, campaign_name, placements_removed_count, roi_before, cost_before, executed_at")
          .order("executed_at", { ascending: false }).limit(PAGE_PER_SOURCE),
        supabase.from("campaigns").select("campaign_id, name"),
      ]);

      // Build a campaign_id → name lookup once; many source tables don't
      // carry the name themselves and falling back to the ID is unreadable.
      const nameOf = new Map<string, string>();
      for (const c of (campaigns ?? []) as Array<{ campaign_id: string; name: string }>) {
        nameOf.set(String(c.campaign_id), c.name);
      }

      const all: Event[] = [];

      for (const r of (autoLogs ?? []) as any[]) {
        const status = (r.decision || "executed").toLowerCase();
        all.push({
          id: `al:${r.id}`,
          when: r.created_at,
          origin: "Automação",
          action: r.action ?? "—",
          status,
          campaign_id: String(r.campaign_id ?? ""),
          campaign_name: nameOf.get(String(r.campaign_id ?? "")) ?? null,
          details: detailsForAuto(r),
        });
      }

      for (const r of (funnelLogs ?? []) as any[]) {
        all.push({
          id: `fl:${r.id}`,
          when: r.created_at,
          origin: "Funil",
          action: r.action ?? "—",
          status: r.dry_run ? "dry-run" : "executed",
          campaign_id: String(r.campaign_id ?? ""),
          campaign_name: r.campaign_name ?? nameOf.get(String(r.campaign_id ?? "")) ?? null,
          details: detailsForFunnel(r),
        });
      }

      for (const r of (restarts ?? []) as any[]) {
        // campaign_restart_flow has many state rows per flow; treat each as
        // a single "init/last_action" event.
        all.push({
          id: `rs:${r.id}`,
          when: r.last_action_at ?? r.created_at,
          origin: "Restart",
          action: r.last_action ?? r.stage ?? "—",
          status: r.status ?? "active",
          campaign_id: String(r.campaign_id ?? ""),
          campaign_name: nameOf.get(String(r.campaign_id ?? "")) ?? null,
          details: r.notes ?? `Stage: ${r.stage ?? "?"} · budget R$ ${Number(r.initial_budget ?? 0).toFixed(0)}/day`,
        });
      }

      for (const r of (expansions ?? []) as any[]) {
        all.push({
          id: `ex:${r.id}`,
          when: r.executed_at ?? r.created_at,
          origin: "Geo",
          action: r.action ?? "expand",
          status: r.status ?? "executed",
          campaign_id: String(r.original_campaign_id ?? ""),
          campaign_name: r.original_campaign_name ?? nameOf.get(String(r.original_campaign_id ?? "")) ?? null,
          details: detailsForGeo(r),
        });
      }

      for (const r of (migrations ?? []) as any[]) {
        all.push({
          id: `mg:${r.id}`,
          when: r.created_at,
          origin: "Migração",
          action: "migrate",
          status: r.status ?? "pending",
          campaign_id: String(r.source_campaign_id ?? ""),
          campaign_name: r.source_campaign_name ?? nameOf.get(String(r.source_campaign_id ?? "")) ?? null,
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
          campaign_id: String(r.campaign_id ?? ""),
          campaign_name: r.campaign_name ?? nameOf.get(String(r.campaign_id ?? "")) ?? null,
          details: `Removidos ${r.placements_removed_count ?? 0} placement(s) · ROI antes ${fmtRoi(r.roi_before)} · custo antes R$ ${Number(r.cost_before ?? 0).toFixed(0)}`,
        });
      }

      // Sort desc by timestamp; events without a parseable timestamp drift
      // to the bottom (rare — most tables enforce NOT NULL on created_at).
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

  useEffect(() => { void load(); }, []);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return events.filter((e) => {
      if (origin !== "all" && e.origin !== origin) return false;
      if (!q) return true;
      const hay = `${e.campaign_id} ${e.campaign_name ?? ""} ${e.action} ${e.details}`.toLowerCase();
      return hay.includes(q);
    });
  }, [events, origin, search]);

  // Count per origin for the filter dropdown labels.
  const byOrigin = useMemo(() => {
    const m: Record<Origin, number> = {
      "Automação": 0, "Funil": 0, "Restart": 0, "Geo": 0, "Migração": 0, "Cleanup": 0,
    };
    for (const e of events) m[e.origin]++;
    return m;
  }, [events]);

  const total = events.length;
  const shown = filtered.slice(0, visible);

  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <CardTitle className="flex items-center gap-2">
              <History className="h-5 w-5" /> Histórico unificado
            </CardTitle>
            <p className="text-xs text-muted-foreground mt-1">
              Todas as ações executadas por automação: cleanup, funil, geo-expansion, migração e restart.
            </p>
          </div>
          <Button size="sm" variant="outline" onClick={load} disabled={loading} className="gap-2">
            {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
            Atualizar
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-3 mt-4">
          <Select value={origin} onValueChange={(v) => setOrigin(v as any)}>
            <SelectTrigger className="h-8 w-[200px] text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Todas as origens ({total})</SelectItem>
              {(Object.keys(byOrigin) as Origin[])
                .filter((o) => byOrigin[o] > 0)
                .map((o) => (
                  <SelectItem key={o} value={o}>{o} ({byOrigin[o]})</SelectItem>
                ))}
            </SelectContent>
          </Select>

          <div className="relative flex-1 min-w-[240px] max-w-md">
            <Search className="absolute left-2 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
            <Input
              placeholder="Buscar por campanha, ação, motivo…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="h-8 pl-7 text-xs"
            />
          </div>

          <Badge variant="outline" className="text-xs">
            {filtered.length.toLocaleString("pt-BR")} eventos
          </Badge>
        </div>
      </CardHeader>

      <CardContent>
        {loading && events.length === 0 ? (
          <div className="text-center py-10 text-sm text-muted-foreground">
            Carregando histórico…
          </div>
        ) : filtered.length === 0 ? (
          <div className="text-center py-10 text-sm text-muted-foreground">
            Nenhum evento corresponde aos filtros.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-[140px]">Quando</TableHead>
                  <TableHead className="w-[100px]">Origem</TableHead>
                  <TableHead className="w-[180px]">Ação</TableHead>
                  <TableHead className="w-[110px]">Status</TableHead>
                  <TableHead className="w-[200px]">Campanha</TableHead>
                  <TableHead>Detalhes</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {shown.map((e) => (
                  <TableRow key={e.id}>
                    <TableCell className="text-[11px] text-muted-foreground tabular-nums">
                      {fmtWhen(e.when)}
                    </TableCell>
                    <TableCell>
                      <Badge variant="outline" className={cn("text-[10px]", ORIGIN_COLOR[e.origin])}>
                        {e.origin}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-xs">
                      <Badge variant="outline" className="text-[10px] font-mono">{e.action}</Badge>
                    </TableCell>
                    <TableCell>
                      <Badge className={cn("text-[10px]", STATUS_COLOR[e.status] ?? "bg-slate-500 text-white")}>
                        {e.status}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-xs max-w-[200px]">
                      <div className="truncate font-medium" title={e.campaign_name ?? e.campaign_id}>
                        {e.campaign_name ?? "—"}
                      </div>
                      <div className="text-[10px] text-muted-foreground font-mono truncate">
                        {e.campaign_id}
                      </div>
                    </TableCell>
                    <TableCell className="text-[11px] text-muted-foreground max-w-[480px]">
                      <div className="truncate" title={e.details}>{e.details}</div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}

        {filtered.length > shown.length && (
          <div className="text-center mt-4">
            <Button size="sm" variant="outline" onClick={() => setVisible((v) => v + 200)}>
              Carregar mais ({filtered.length - shown.length} restantes)
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

// ============ helpers ============

function fmtWhen(iso: string) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  // pt-BR style: 10/06/2026, 15:21:29
  return d.toLocaleString("pt-BR", {
    day: "2-digit", month: "2-digit", year: "numeric",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
}

function fmtRoi(v: unknown) {
  const n = Number(v);
  if (!Number.isFinite(n)) return "—";
  return `${n.toFixed(1)}%`;
}

function detailsForAuto(r: any) {
  const parts: string[] = [];
  if (r.reason) parts.push(r.reason);
  if (r.lifecycle_from && r.lifecycle_to && r.lifecycle_from !== r.lifecycle_to) {
    parts.push(`${r.lifecycle_from} → ${r.lifecycle_to}`);
  }
  return parts.join(" · ") || r.action || "—";
}

function detailsForFunnel(r: any) {
  const bits: string[] = [];
  if (r.reason) bits.push(r.reason);
  if (r.status_from && r.status_to && r.status_from !== r.status_to) {
    bits.push(`${r.status_from} → ${r.status_to}`);
  }
  if (r.roi_pct != null) bits.push(`ROI ${Number(r.roi_pct).toFixed(1)}%`);
  if (r.delivery_rate != null) bits.push(`delivery ${(Number(r.delivery_rate) * 100).toFixed(0)}%`);
  return bits.join(" · ");
}

function detailsForGeo(r: any) {
  const bits: string[] = [];
  if (r.country_name) bits.push(`País: ${r.country_name}`);
  if (r.roi_pct != null) bits.push(`ROI ${Number(r.roi_pct).toFixed(1)}%`);
  if (r.cost_brl != null) bits.push(`custo R$ ${Number(r.cost_brl).toFixed(0)}`);
  if (r.error) bits.push(`erro: ${String(r.error).slice(0, 100)}`);
  return bits.join(" · ");
}
