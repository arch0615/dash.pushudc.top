import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Pause, Play, TrendingUp, ChevronDown, ChevronUp, ChevronsUpDown, Loader2, ShieldX, ExternalLink, Copy, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight } from "lucide-react";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
  DropdownMenuLabel, DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { fmtCurrency, fmtUSD, fmtPercent, fmtNumber } from "@/lib/format";
import { toast } from "@/hooks/use-toast";
import { supabase } from "@/integrations/supabase/client";
import type { CampaignAggregate } from "@/types/domain";
import { RestartCampaignButton, RestartStatusBadge, useRestartFlows } from "./RestartCampaignButton";
import { CampaignHistoryButton } from "./CampaignHistoryButton";
import {
  CampaignsColumnsPicker,
  loadStoredColumns,
  type CampaignColumnKey,
} from "./CampaignsColumnsPicker";
import { AttachHtml5Button } from "./AttachHtml5Button";

type SortKey =
  | "spend" | "revenue" | "profit" | "roi" | "roas" | "ecpm"
  | "impressions" | "clicks" | "ctr" | "conversions" | "convRate" | "cpa";
type SortDir = "desc" | "asc";

// Derived metrics not stored on CampaignAggregate but needed for sorting.
function derivedMetric(c: CampaignAggregate, key: SortKey): number {
  if (key === "ctr") return c.impressions > 0 ? (c.clicks / c.impressions) * 100 : 0;
  if (key === "convRate") return c.clicks > 0 ? (c.conversions / c.clicks) * 100 : 0;
  if (key === "cpa") return c.conversions > 0 ? c.spend / c.conversions : 0;
  return Number((c as unknown as Record<string, unknown>)[key] ?? 0);
}

// Resolves one final URL per campaign. Primary source: campaigns.final_urls
// (synced directly from the Google Ads `campaign.final_urls` GAQL field —
// covers every campaign, populated by google-ads-sync-campaigns). Fallback:
// ads_placements.target_url sampled by the lazy per-campaign placement sync
// (covers ~40% of campaigns, lingers from the old pipeline).
function useCampaignFinalUrls(campaignIds: string[]) {
  return useQuery<Map<string, string>>({
    queryKey: ["campaign-final-urls", campaignIds.sort().join(",")],
    enabled: campaignIds.length > 0,
    staleTime: 5 * 60 * 1000,
    queryFn: async () => {
      const out = new Map<string, string>();
      for (let i = 0; i < campaignIds.length; i += 100) {
        const chunk = campaignIds.slice(i, i + 100);
        // Primary: campaigns.final_urls — canonical destination per campaign.
        const { data: campRows, error: campErr } = await supabase
          .from("campaigns")
          .select("campaign_id, final_urls")
          .in("campaign_id", chunk);
        if (campErr) throw campErr;
        for (const row of campRows ?? []) {
          const cid = String((row as { campaign_id: string }).campaign_id);
          const urls = (row as { final_urls?: string[] | null }).final_urls;
          if (!out.has(cid) && Array.isArray(urls) && urls.length > 0 && urls[0]) {
            out.set(cid, String(urls[0]));
          }
        }
        // Fallback: ads_placements.target_url for any campaign that didn't
        // have final_urls (older syncs, or campaigns without final_urls
        // set at the API level — rare, mostly Performance Max).
        const missing = chunk.filter((cid) => !out.has(cid));
        if (missing.length > 0) {
          const { data, error } = await supabase
            .from("ads_placements")
            .select("campaign_id, target_url, date")
            .in("campaign_id", missing)
            .not("target_url", "is", null)
            .order("date", { ascending: false })
            .limit(2000);
          if (error) throw error;
          for (const row of data ?? []) {
            const cid = String((row as { campaign_id: string }).campaign_id);
            if (!out.has(cid) && (row as { target_url?: string | null }).target_url) {
              out.set(cid, String((row as { target_url: string }).target_url));
            }
          }
        }
      }
      return out;
    },
  });
}

function shortenUrl(url: string): string {
  try {
    const u = new URL(url);
    const path = u.pathname.length > 1 ? u.pathname.replace(/\/$/, "") : "";
    return `${u.host}${path}`;
  } catch {
    return url;
  }
}

interface Props {
  campaigns: CampaignAggregate[];
  downAccountIds?: Set<string>;
  onPause?: (campaignId: string) => void;
  onBoost?: (campaignId: string) => void;
  onRefresh?: () => Promise<void> | void;
}

export function CampaignsTable({ campaigns, downAccountIds, onPause, onBoost, onRefresh }: Props) {
  const [busy, setBusy] = useState<string | null>(null);
  const restartFlows = useRestartFlows();
  const finalUrlsQuery = useCampaignFinalUrls(campaigns.map((c) => c.campaign_id));
  // Padrão: ROI DESC. null = sem ordenação (ordem original)
  const [sort, setSort] = useState<{ key: SortKey; dir: SortDir } | null>({ key: "roi", dir: "desc" });
  // Visibilidade de colunas. Lê do localStorage no primeiro render, persiste
  // dentro do ColumnsPicker. Nome e Ações são sempre visíveis (fixos).
  const [visibleCols, setVisibleCols] = useState<Set<CampaignColumnKey>>(() => loadStoredColumns());
  const show = (key: CampaignColumnKey) => visibleCols.has(key);

  const handleSort = (key: SortKey) => {
    setSort((cur) => {
      if (!cur || cur.key !== key) return { key, dir: "desc" };
      if (cur.dir === "desc") return { key, dir: "asc" };
      return null; // 3º clique remove ordenação
    });
  };

  const sortedCampaigns = useMemo(() => {
    if (!sort) return campaigns;
    const arr = [...campaigns];
    const mult = sort.dir === "desc" ? -1 : 1;
    arr.sort((a, b) => {
      const av = derivedMetric(a, sort.key);
      const bv = derivedMetric(b, sort.key);
      if (av === bv) return 0;
      return av < bv ? -1 * mult : 1 * mult;
    });
    return arr;
  }, [campaigns, sort]);

  // ── Pagination state ────────────────────────────────────────────────
  // pageSize 0 = "all"; stored as number to keep the Select's value type tidy.
  const [pageSize, setPageSize] = useState<number>(25);
  const [page, setPage] = useState<number>(1);
  const totalRows = sortedCampaigns.length;
  const totalPages = pageSize > 0 ? Math.max(1, Math.ceil(totalRows / pageSize)) : 1;
  // Reset to page 1 when filters change (campaign list shrinks/grows) OR when
  // the chosen pageSize would put us beyond the last page.
  useEffect(() => {
    if (page > totalPages) setPage(1);
  }, [page, totalPages]);
  const startIdx = pageSize > 0 ? (page - 1) * pageSize : 0;
  const endIdx = pageSize > 0 ? Math.min(startIdx + pageSize, totalRows) : totalRows;
  const visibleCampaigns = useMemo(
    () => (pageSize > 0 ? sortedCampaigns.slice(startIdx, endIdx) : sortedCampaigns),
    [sortedCampaigns, pageSize, startIdx, endIdx],
  );

  const SortIcon = ({ k }: { k: SortKey }) => {
    if (!sort || sort.key !== k) return <ChevronsUpDown className="h-3 w-3 opacity-40" />;
    return sort.dir === "desc"
      ? <ChevronDown className="h-3 w-3" />
      : <ChevronUp className="h-3 w-3" />;
  };

  const SortHead = ({ k, label }: { k: SortKey; label: string }) => {
    const active = sort?.key === k;
    return (
      <TableHead className={cn("text-right", active && "bg-primary/5")}>
        <button
          type="button"
          onClick={() => handleSort(k)}
          className={cn(
            "inline-flex items-center gap-1 ml-auto select-none hover:text-foreground transition-colors",
            active ? "text-foreground font-semibold" : "text-muted-foreground",
          )}
        >
          {label}
          <SortIcon k={k} />
        </button>
      </TableHead>
    );
  };

  const callMutate = async (label: string, body: Record<string, unknown>, key: string) => {
    setBusy(key);
    const { data, error } = await supabase.functions.invoke<{
      ok?: boolean; error?: string; ad_groups_updated?: number; new_status?: string;
      budget_from?: number; budget_to?: number;
    }>("google-ads-mutate", { body });
    setBusy(null);
    if (error || data?.error) {
      toast({
        title: `Erro: ${label}`,
        description: data?.error ?? error?.message ?? "Falha desconhecida",
        variant: "destructive",
      });
      return;
    }
    let description = `${data?.ad_groups_updated ?? 0} ad group(s) atualizados`;
    if (data?.new_status) description = `Status alterado para ${data.new_status}`;
    else if (data?.budget_to != null) description = `Orçamento: ${data.budget_from?.toFixed(2)} → ${data.budget_to.toFixed(2)}`;
    toast({ title: label, description });
    await onRefresh?.();
  };

  // Total column count for the empty-state colSpan: 2 fixed (Nome + Ações)
  // plus every toggleable column currently visible.
  const colSpan = 2 + visibleCols.size;

  const tableScrollRef = useRef<HTMLDivElement>(null);
  const topScrollRef = useRef<HTMLDivElement>(null);
  const phantomRef = useRef<HTMLDivElement>(null);

  // Two independent jobs:
  //
  // (a) Width sync via rAF: every frame, copy the bottom wrapper's
  //     scrollWidth onto the phantom div inside the top wrapper. That
  //     keeps both wrappers' scroll ranges identical, so pixel-level
  //     scrollLeft sync lands at the same proportional position on both
  //     sides. Direct DOM mutation (phantom.style.width = ...) — no
  //     React state, so no re-render churn.
  //
  // (b) Scroll sync via NATIVE scroll events: when one side scrolls,
  //     copy its scrollLeft to the other. A `syncing` latch prevents
  //     the echoed scroll event from bouncing back and creating a
  //     feedback loop.
  useEffect(() => {
    let raf = 0;
    let lastWidth = -1;
    const tick = () => {
      const wrapper = tableScrollRef.current;
      const phantom = phantomRef.current;
      if (wrapper && phantom) {
        const inner = wrapper.querySelector("table");
        const w = Math.max(
          wrapper.scrollWidth || 0,
          inner ? (inner as HTMLElement).offsetWidth || 0 : 0,
        );
        if (w > 0 && w !== lastWidth) {
          phantom.style.width = w + "px";
          lastWidth = w;
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);

  useEffect(() => {
    const top = topScrollRef.current;
    const bottom = tableScrollRef.current;
    if (!top || !bottom) return;
    let syncing = false;
    const onTopScroll = () => {
      if (syncing) return;
      syncing = true;
      bottom.scrollLeft = top.scrollLeft;
      requestAnimationFrame(() => { syncing = false; });
    };
    const onBottomScroll = () => {
      if (syncing) return;
      syncing = true;
      top.scrollLeft = bottom.scrollLeft;
      requestAnimationFrame(() => { syncing = false; });
    };
    top.addEventListener("scroll", onTopScroll, { passive: true });
    bottom.addEventListener("scroll", onBottomScroll, { passive: true });
    return () => {
      top.removeEventListener("scroll", onTopScroll);
      bottom.removeEventListener("scroll", onBottomScroll);
    };
  }, []);

  // Mouse wheel over the top strip → forward to the bottom. Vertical
  // wheel becomes horizontal scroll. Bottom's scroll event then drives
  // the sync handler above, moving the top thumb on the next paint.
  useEffect(() => {
    const top = topScrollRef.current;
    const bottom = tableScrollRef.current;
    if (!top || !bottom) return;
    const onWheel = (e: WheelEvent) => {
      const dx = e.deltaX || e.deltaY;
      if (dx === 0) return;
      e.preventDefault();
      bottom.scrollLeft += dx;
    };
    top.addEventListener("wheel", onWheel, { passive: false });
    return () => { top.removeEventListener("wheel", onWheel); };
  }, []);

  // The header row, factored out so the visible table and the hidden
  // top-mirror share the SAME JSX. If columns change, both render the
  // same set — so widths stay in sync without any measurement.
  const renderHeaderRow = () => (
    <TableRow className="bg-muted/50 hover:bg-muted/50">
      {show("campaign_id") && <TableHead className="w-[120px]">Campaign ID</TableHead>}
      <TableHead>Nome</TableHead>
      {show("final_url")   && <TableHead className="w-[320px]">Final URL</TableHead>}
      {show("spend")       && <SortHead k="spend" label="Gasto" />}
      {show("revenue")     && <SortHead k="revenue" label="Receita" />}
      {show("profit")      && <SortHead k="profit" label="Lucro" />}
      {show("roi")         && <SortHead k="roi" label="ROI" />}
      {show("roas")        && <SortHead k="roas" label="ROAS" />}
      {show("ecpm")        && <SortHead k="ecpm" label="eCPM" />}
      {show("impressions") && <SortHead k="impressions" label="Impr." />}
      {show("clicks")      && <SortHead k="clicks" label="Cliques" />}
      {show("ctr")         && <SortHead k="ctr" label="CTR" />}
      {show("conversions") && <SortHead k="conversions" label="Conv." />}
      {show("convRate")    && <SortHead k="convRate" label="Tx. Conv." />}
      {show("cpa")         && <SortHead k="cpa" label="CPA" />}
      <TableHead className="w-[360px] text-right pr-6">Ações</TableHead>
    </TableRow>
  );

  return (
    <div className="rounded-xl border border-border bg-card shadow-elegant overflow-hidden">
      <div className="flex items-center justify-end gap-2 px-4 py-2 border-b border-border bg-muted/30">
        <CampaignsColumnsPicker visible={visibleCols} onChange={setVisibleCols} />
      </div>
      {/* Top scrollbar: real native browser scrollbar at the bottom edge
          of a thin 14px strip. The phantom div's width is set every
          frame by the rAF loop above (via phantomRef → direct DOM, no
          React state). Initial inline width of 3000px guarantees the
          scrollbar is visible on first paint, before the rAF kicks in. */}
      <div
        ref={topScrollRef}
        className="scroll-x-always"
        style={{ height: 14, overflowY: "hidden" }}
        aria-hidden="true"
      >
        <div ref={phantomRef} style={{ width: 3000, height: 1 }} />
      </div>
      <div
        ref={tableScrollRef}
        className="scroll-x-always"
      >
        <table className="w-full caption-bottom text-sm" style={{ minWidth: "max-content" }}>
          <TableHeader>
            {renderHeaderRow()}
          </TableHeader>
          <TableBody>
            {sortedCampaigns.length === 0 && (
              <TableRow>
                <TableCell colSpan={colSpan} className="text-center text-muted-foreground py-10">
                  Nenhuma campanha com dados. Conecte uma conta Google Ads na aba "Integrações".
                </TableCell>
              </TableRow>
            )}
            {visibleCampaigns.map((c) => {
              const positive = c.profit >= 0;
              const isPaused = c.status === "paused";
              const accountDown = !!(c.google_account_id && downAccountIds?.has(c.google_account_id));
              const rowKey = c.campaign_id;
              const loading = busy === rowKey;
              return (
                <TableRow key={c.campaign_id} className={cn("group", accountDown && "bg-danger-soft/20")}>
                  {show("campaign_id") && (
                    <TableCell className="font-mono text-xs text-muted-foreground">
                      {c.campaign_id}
                    </TableCell>
                  )}
                  <TableCell className="font-medium">
                    <div className="flex items-center gap-2">
                      <span className={cn(
                        "h-1.5 w-1.5 rounded-full",
                        accountDown ? "bg-danger" :
                        c.status === "enabled" ? "bg-success" : isPaused ? "bg-warning" : "bg-muted-foreground"
                      )} />
                      <span className={cn("truncate max-w-[600px]", accountDown && "text-danger")} title={c.name}>{c.name}</span>
                      {accountDown && (
                        <Badge variant="destructive" className="text-[10px] gap-1">
                          <ShieldX className="h-3 w-3" /> Conta suspensa
                        </Badge>
                      )}
                      <RestartStatusBadge flow={restartFlows.data?.get(c.campaign_id)} />
                    </div>
                  </TableCell>
                  {show("final_url") && (
                    <TableCell className="text-xs">
                      {(() => {
                        const url = finalUrlsQuery.data?.get(c.campaign_id);
                        if (!url) return <span className="text-muted-foreground">—</span>;
                        return (
                          <div className="flex items-center gap-1.5 min-w-0">
                            <a
                              href={url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="text-primary hover:underline truncate inline-flex items-center gap-1 max-w-[280px]"
                              title={url}
                            >
                              <ExternalLink className="h-3 w-3 shrink-0" />
                              <span className="truncate">{shortenUrl(url)}</span>
                            </a>
                            <button
                              type="button"
                              onClick={() => {
                                navigator.clipboard.writeText(url);
                                toast({ title: "URL copiada" });
                              }}
                              className="text-muted-foreground hover:text-foreground shrink-0"
                              title="Copiar URL"
                            >
                              <Copy className="h-3 w-3" />
                            </button>
                          </div>
                        );
                      })()}
                    </TableCell>
                  )}
                  {show("spend") && (
                    <TableCell className="text-right tabular-nums">{fmtCurrency(c.spend)}</TableCell>
                  )}
                  {show("revenue") && (
                    <TableCell className="text-right tabular-nums">
                      <div>{fmtUSD(c.revenue)}</div>
                      <div className="text-[10px] text-muted-foreground">
                        ≈ {fmtCurrency(c.revenue_brl ?? (c.revenue * 5.05))}
                      </div>
                    </TableCell>
                  )}
                  {show("profit") && (
                    <TableCell
                      className={cn(
                        "text-right font-semibold tabular-nums",
                        positive ? "text-success" : "text-danger",
                      )}
                    >
                      {fmtCurrency(c.profit)}
                    </TableCell>
                  )}
                  {show("roi") && (
                    <TableCell className="text-right">
                      <span
                        className={cn(
                          "inline-flex items-center rounded-md px-2 py-0.5 text-xs font-semibold tabular-nums",
                          positive ? "bg-success-soft text-success" : "bg-danger-soft text-danger",
                        )}
                      >
                        {fmtPercent(c.roi)}
                      </span>
                    </TableCell>
                  )}
                  {show("roas") && (
                    <TableCell className="text-right tabular-nums text-muted-foreground">
                      {(Number(c.roas) || 0).toFixed(2)}x
                    </TableCell>
                  )}
                  {show("ecpm") && (
                    <TableCell className="text-right tabular-nums text-muted-foreground">
                      {fmtUSD(Number(c.ecpm) || 0)}
                    </TableCell>
                  )}
                  {show("impressions") && (
                    <TableCell className="text-right tabular-nums text-muted-foreground">
                      {fmtNumber(c.impressions)}
                    </TableCell>
                  )}
                  {show("clicks") && (
                    <TableCell className="text-right tabular-nums text-muted-foreground">
                      {fmtNumber(c.clicks)}
                    </TableCell>
                  )}
                  {show("ctr") && (
                    <TableCell className="text-right tabular-nums text-muted-foreground">
                      {c.impressions > 0 ? `${((c.clicks / c.impressions) * 100).toFixed(2)}%` : "—"}
                    </TableCell>
                  )}
                  {show("conversions") && (
                    <TableCell className="text-right tabular-nums text-muted-foreground">
                      {fmtNumber(Math.round(c.conversions))}
                    </TableCell>
                  )}
                  {show("convRate") && (
                    <TableCell className="text-right tabular-nums text-muted-foreground">
                      {c.clicks > 0 ? `${((c.conversions / c.clicks) * 100).toFixed(2)}%` : "—"}
                    </TableCell>
                  )}
                  {show("cpa") && (
                    <TableCell className="text-right tabular-nums text-muted-foreground">
                      {c.conversions > 0 ? fmtCurrency(c.spend / c.conversions) : "—"}
                    </TableCell>
                  )}
                  <TableCell className="text-right pr-6">
                    <div className="flex justify-end gap-1.5 flex-nowrap">
                      {loading ? (
                        <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
                      ) : (
                        <>
                          <Button
                            size="sm"
                            variant="ghost"
                            className={cn(
                              "h-8 px-2",
                              isPaused ? "text-success hover:text-success" : "text-warning hover:text-warning",
                            )}
                            title={isPaused ? "Ativar campanha" : "Pausar campanha"}
                            onClick={() => callMutate(
                              isPaused ? "Campanha ativada" : "Campanha pausada",
                              { action: "set_status", campaign_id: c.campaign_id, status: isPaused ? "ENABLED" : "PAUSED" },
                              rowKey,
                            )}
                          >
                            {isPaused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
                          </Button>

                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button size="sm" variant="outline" className="h-8 px-2 text-xs gap-1">
                                CPA <ChevronDown className="h-3 w-3" />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end" className="w-48">
                              <DropdownMenuLabel className="text-xs">Target CPA (ad groups)</DropdownMenuLabel>
                              <DropdownMenuSeparator />
                              <DropdownMenuItem onClick={() => callMutate("CPA +20%", { action: "adjust_cpa", campaign_id: c.campaign_id, delta_pct: 20 }, rowKey)}>
                                <ChevronUp className="h-3.5 w-3.5 mr-2 text-warning" /> Aumentar 20%
                              </DropdownMenuItem>
                              <DropdownMenuItem onClick={() => callMutate("CPA +10%", { action: "adjust_cpa", campaign_id: c.campaign_id, delta_pct: 10 }, rowKey)}>
                                <ChevronUp className="h-3.5 w-3.5 mr-2 text-warning" /> Aumentar 10%
                              </DropdownMenuItem>
                              <DropdownMenuSeparator />
                              <DropdownMenuItem onClick={() => callMutate("CPA -10%", { action: "adjust_cpa", campaign_id: c.campaign_id, delta_pct: -10 }, rowKey)}>
                                <ChevronDown className="h-3.5 w-3.5 mr-2 text-success" /> Reduzir 10%
                              </DropdownMenuItem>
                              <DropdownMenuItem onClick={() => callMutate("CPA -20%", { action: "adjust_cpa", campaign_id: c.campaign_id, delta_pct: -20 }, rowKey)}>
                                <ChevronDown className="h-3.5 w-3.5 mr-2 text-success" /> Reduzir 20%
                              </DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>

                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button size="sm" variant="outline" className="h-8 px-2 text-xs gap-1">
                                Orçamento <ChevronDown className="h-3 w-3" />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end" className="w-48">
                              <DropdownMenuLabel className="text-xs">Orçamento da campanha</DropdownMenuLabel>
                              <DropdownMenuSeparator />
                              <DropdownMenuItem onClick={() => callMutate("Orçamento +20%", { action: "adjust_budget", campaign_id: c.campaign_id, delta_pct: 20 }, rowKey)}>
                                <ChevronUp className="h-3.5 w-3.5 mr-2 text-success" /> Aumentar 20%
                              </DropdownMenuItem>
                              <DropdownMenuItem onClick={() => callMutate("Orçamento +10%", { action: "adjust_budget", campaign_id: c.campaign_id, delta_pct: 10 }, rowKey)}>
                                <ChevronUp className="h-3.5 w-3.5 mr-2 text-success" /> Aumentar 10%
                              </DropdownMenuItem>
                              <DropdownMenuSeparator />
                              <DropdownMenuItem onClick={() => callMutate("Orçamento -10%", { action: "adjust_budget", campaign_id: c.campaign_id, delta_pct: -10 }, rowKey)}>
                                <ChevronDown className="h-3.5 w-3.5 mr-2 text-warning" /> Reduzir 10%
                              </DropdownMenuItem>
                              <DropdownMenuItem onClick={() => callMutate("Orçamento -20%", { action: "adjust_budget", campaign_id: c.campaign_id, delta_pct: -20 }, rowKey)}>
                                <ChevronDown className="h-3.5 w-3.5 mr-2 text-warning" /> Reduzir 20%
                              </DropdownMenuItem>
                              {onBoost && (
                                <>
                                  <DropdownMenuSeparator />
                                  <DropdownMenuItem onClick={() => onBoost(c.campaign_id)}>
                                    <TrendingUp className="h-3.5 w-3.5 mr-2 text-primary" /> Boost (regra interna)
                                  </DropdownMenuItem>
                                </>
                              )}
                            </DropdownMenuContent>
                          </DropdownMenu>

                          <CampaignHistoryButton
                            campaignId={c.campaign_id}
                            campaignName={c.name}
                          />

                          <RestartCampaignButton
                            campaignId={c.campaign_id}
                            campaignName={c.name}
                            onChanged={() => { restartFlows.refetch(); onRefresh?.(); }}
                          />

                          <AttachHtml5Button
                            campaignId={c.campaign_id}
                            campaignName={c.name}
                            googleAccountId={(c as any).google_account_id ?? null}
                          />
                        </>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </table>
      </div>

      {/* Pagination footer */}
      <div className="flex flex-col sm:flex-row items-center justify-between gap-3 px-4 py-3 border-t border-border bg-muted/30">
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <span>Linhas por página:</span>
          <Select
            value={String(pageSize)}
            onValueChange={(v) => {
              setPageSize(Number(v));
              setPage(1);
            }}
          >
            <SelectTrigger className="h-8 w-[88px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="10">10</SelectItem>
              <SelectItem value="25">25</SelectItem>
              <SelectItem value="50">50</SelectItem>
              <SelectItem value="100">100</SelectItem>
              <SelectItem value="0">Todas</SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div className="flex items-center gap-3 text-sm">
          <span className="text-muted-foreground tabular-nums">
            {totalRows === 0
              ? "Nenhum resultado"
              : pageSize > 0
                ? `${startIdx + 1}–${endIdx} de ${totalRows}`
                : `${totalRows} resultado${totalRows === 1 ? "" : "s"}`}
          </span>

          {pageSize > 0 && totalPages > 1 && (
            <div className="flex items-center gap-1">
              <Button
                variant="outline" size="sm"
                className="h-8 w-8 p-0"
                disabled={page === 1}
                onClick={() => setPage(1)}
                title="Primeira página"
              >
                <ChevronsLeft className="h-4 w-4" />
              </Button>
              <Button
                variant="outline" size="sm"
                className="h-8 w-8 p-0"
                disabled={page === 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                title="Página anterior"
              >
                <ChevronLeft className="h-4 w-4" />
              </Button>
              <span className="text-xs text-muted-foreground tabular-nums px-2 min-w-[70px] text-center">
                {page} / {totalPages}
              </span>
              <Button
                variant="outline" size="sm"
                className="h-8 w-8 p-0"
                disabled={page === totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                title="Próxima página"
              >
                <ChevronRight className="h-4 w-4" />
              </Button>
              <Button
                variant="outline" size="sm"
                className="h-8 w-8 p-0"
                disabled={page === totalPages}
                onClick={() => setPage(totalPages)}
                title="Última página"
              >
                <ChevronsRight className="h-4 w-4" />
              </Button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
