import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  BarChart3, DollarSign, Plus, RefreshCw, TrendingDown,
  TrendingUp, Wallet, Settings, Plug, LayoutDashboard, MapPin, Repeat, Globe, Bot, Sparkles, CalendarDays, Rocket,
  LogOut, History, ShieldCheck,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { toast } from "@/hooks/use-toast";
import { useAuth } from "@/contexts/AuthContext";
import { useDashboardData } from "@/hooks/useDashboardData";
import { HistoryTab } from "@/components/dashboard/HistoryTab";
import { SuperAdminTab } from "@/components/dashboard/SuperAdminTab";
import { evaluate } from "@/engine/rules";
import { fmtCurrency, fmtUSD, fmtPercent } from "@/lib/format";
import { DashboardErrorBoundary } from "@/components/dashboard/DashboardErrorBoundary";
import { MetricCard } from "@/components/dashboard/MetricCard";
import { AlertsPanel } from "@/components/dashboard/AlertsPanel";
import { CampaignsRanking, PlacementsRanking } from "@/components/dashboard/Rankings";
import { RoiChart } from "@/components/dashboard/RoiChart";
import { CampaignsTable } from "@/components/dashboard/CampaignsTable";
import { RulesPanel } from "@/components/dashboard/RulesPanel";
import { IntegrationsPanel } from "@/components/dashboard/IntegrationsPanel";
import { FilterBar, presetFromRange, type DashboardFilters } from "@/components/dashboard/FilterBar";
import { GlobalSiteSelector } from "@/components/dashboard/GlobalSiteSelector";
import { FilterProvider, useDashboardFilters } from "@/contexts/FilterContext";
import { useQuery } from "@tanstack/react-query";
import { SegmentTabs } from "@/components/dashboard/SegmentTabs";
import { PlacementsTab } from "@/components/dashboard/PlacementsTab";
import { PlacementFunnelTab } from "@/components/dashboard/PlacementFunnelTab";
import { SmartFunnelPanel } from "@/components/dashboard/SmartFunnelPanel";
import { RetentionTab } from "@/components/dashboard/RetentionTab";
import { CountriesTab } from "@/components/dashboard/CountriesTab";
import { CreativesTab } from "@/components/dashboard/CreativesTab";
import { AutomationTab } from "@/components/dashboard/AutomationTab";
import { ScaleUnlockTab } from "@/components/dashboard/ScaleUnlockTab";
import { MigrationTab } from "@/components/dashboard/MigrationTab";
import { FinancialCalendarTab } from "@/components/dashboard/FinancialCalendarTab";
import { SiteSyncBanner } from "@/components/dashboard/SiteSyncBanner";

import { useAllSitesOnboarding } from "@/hooks/useAllSitesOnboarding";
import type { Campaign, DailyMetric, Placement } from "@/types/domain";
import { REV_SHARE_PCT, NET_FACTOR } from "@/engine/rules";
import { supabase } from "@/integrations/supabase/client";

const Index = () => {
  return (
    <FilterProvider>
      <IndexInner />
    </FilterProvider>
  );
};

const IndexInner = () => {
  const { user, signOut } = useAuth();
  const data = useDashboardData();
  const [evaluating, setEvaluating] = useState(false);
  const { filters, setFilters, range } = useDashboardFilters();
  const [showDebug, setShowDebug] = useState(false);
  const allSites = useAllSitesOnboarding(!!user);
  const [syncingCampaigns, setSyncingCampaigns] = useState(false);

  // Admin gating for the Super Adm tab. Employees never see the trigger,
  // and the backend re-checks server-side on every /team/* call so this is
  // strictly UX, not a security boundary. /team/me returns { is_admin } —
  // we treat a failed/loading call as "not admin" so the tab stays hidden
  // until we're sure (avoids a flash).
  const meQ = useQuery({
    queryKey: ["team-me"],
    enabled: !!user,
    queryFn: async () => {
      const sess = (await supabase.auth.getSession()).data.session;
      const url = `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/team/me`;
      const r = await fetch(url, { headers: { Authorization: `Bearer ${sess?.access_token ?? ""}` } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return (await r.json()) as { is_admin: boolean };
    },
    staleTime: 5 * 60_000,
  });
  const isAdmin = meQ.data?.is_admin === true;

  const syncCampaignsNow = async () => {
    setSyncingCampaigns(true);
    try {
      const { data: r, error } = await supabase.functions.invoke("google-ads-sync-campaigns", {
        body: { date_preset: "LAST_7_DAYS" },
      });
      if (error) throw error;
      const total = (r as any)?.campaigns_upserted ?? (r as any)?.upserted ?? (r as any)?.rows ?? 0;
      toast({ title: "Campanhas sincronizadas", description: `${total} campanha(s) atualizada(s).` });
      await data.refresh();
    } catch (e: any) {
      toast({ title: "Falha ao sincronizar campanhas", description: String(e?.message ?? e), variant: "destructive" });
    } finally {
      setSyncingCampaigns(false);
    }
  };

  // Receita extra (push + outras origens) vinda do GAM por UTM, para somar ao ROI/ROAS
  const extraRevQuery = useQuery({
    queryKey: ["extra-revenue", range.from, range.to, filters.siteId, filters.googleAccountIds.join("|")],
    queryFn: async () => {
      let q = supabase
        .from("gam_campaign_source_revenue")
        .select("utm_source, revenue_usd, date")
        .gte("date", range.from)
        .lte("date", range.to);
      if (filters.siteId !== "all") q = q.eq("site_id", filters.siteId);
      const { data: rows } = await q.limit(5000);
      let push = 0, other = 0;
      for (const r of rows ?? []) {
        const usd = Number((r as any).revenue_usd) || 0;
        const src = String((r as any).utm_source ?? "").toLowerCase();
        if (src === "google") continue;
        if (src === "push") push += usd; else other += usd;
      }
      return { push, other };
    },
    staleTime: 30_000,
  });

  // FX source: ONLY the Supabase `exchange_rates` row maintained by the
  // `fx-sync` edge function (awesomeapi -> BCB-equivalent quote). No
  // external HTTP fallback — Julio reported that mixing FX sources caused
  // small value drifts the client read as bugs. If the table is empty we
  // fall back to a constant 5 so the page still renders rather than
  // showing a different external rate.
  const fxQuery = useQuery<number>({
    queryKey: ["fx-usd-brl"],
    queryFn: async () => {
      const { data } = await supabase
        .from("exchange_rates")
        .select("rate")
        .eq("from_currency", "USD")
        .eq("to_currency", "BRL")
        .maybeSingle();
      const tableRate = Number(data?.rate);
      return Number.isFinite(tableRate) && tableRate > 0 ? tableRate : 5;
    },
    staleTime: 60 * 60 * 1000,
  });

  // Google Ads: usa o updated_at do banco (último sync)
  const adsFreshnessQuery = useQuery({
    queryKey: ["ads-freshness", filters.googleAccountIds.join("|")],
    queryFn: async () => {
      let adsQ = supabase
        .from("daily_metrics")
        .select("updated_at")
        .order("updated_at", { ascending: false })
        .limit(1);
      if (filters.googleAccountIds.length > 0) adsQ = adsQ.in("google_account_id", filters.googleAccountIds);
      const { data } = await adsQ;
      return data?.[0]?.updated_at ?? null;
    },
    staleTime: 15_000,
    refetchInterval: 60_000,
  });

  // GAM: usa apenas o banco local para frescor. Evita chamar relatório GAM ao trocar abas/sites,
  // porque a API externa pode ficar >150s e derrubar a função com 504.
  const gamFreshnessQuery = useQuery({
    queryKey: ["gam-freshness", filters.siteId],
    queryFn: async () => {
      let q = supabase
        .from("site_metrics_daily")
        .select("date, updated_at")
        .order("date", { ascending: false })
        .order("updated_at", { ascending: false })
        .limit(1);
      if (filters.siteId !== "all") q = q.eq("site_id", filters.siteId);
      const { data, error } = await q;
      if (error) throw error;
      const row = data?.[0] as { date?: string; updated_at?: string } | undefined;
      return row?.date
        ? { date: row.date, label: `Ad Manager salvo até: ${row.date}`, updatedAt: row.updated_at ?? null }
        : { date: null, label: "Ad Manager: sem dados salvos", updatedAt: null };
    },
    staleTime: 60_000,
    refetchInterval: 5 * 60_000,
  });

  // Viewability + eCPM por site (GAM)
  // IMPORTANTE: incluímos "hoje" no range (alguns presets como "Últimos 7 dias" param em ontem),
  // pois a sync do GAM grava o dia corrente também.
  // usdBrl is declared further down (after the engine totals) but the
  // queryFn here needs the live rate to USD-normalize mixed-currency
  // revenue for the eCPM card. Read fxQuery directly so the queryKey
  // captures rate changes without depending on the later const.
  const fxRateForMetrics = fxQuery.data ?? 5;
  const siteMetricsQuery = useQuery({
    queryKey: ["site-metrics-daily", filters.siteId, range.from, range.to, fxRateForMetrics],
    // Always enabled — when site=all we aggregate across every site so the
    // second-row cards (VIEWABILITY / ECPM / MOEDA BASE / SITE) match the
    // Lovable layout. Earlier we gated on siteId !== "all", which hid the
    // entire second row when the operator viewed "Todos os sites".
    queryFn: async () => {
      // Use the user-selected window exactly. Previous version expanded
      // `to` to TODAY whenever it was older than today — meant to "always
      // include today" but it caused the ECPM/Viewability cards to leak
      // today's data into "Ontem" / "Últimos 7 dias" etc. (Julio reported
      // 11.692 impressions for Diario Vagas on 03/06 when the real day
      // was 6.044 — exactly 03/06 + 04/06 partial.)
      let q = supabase
        .from("site_metrics_daily")
        .select("date, site_id, impressions, measurable_impressions, viewable_impressions, revenue_native, currency, ecpm_native")
        .gte("date", range.from).lte("date", range.to)
        .order("date", { ascending: false })
        .limit(2000);
      if (filters.siteId !== "all") q = q.eq("site_id", filters.siteId);
      const { data, error } = await q;
      if (error) {
        console.error("[site-metrics-daily] query error", error);
        throw error;
      }
      const rows = data ?? [];
      // Normalize revenue to USD before summing — across sites the
      // revenue_native column mixes USD and BRL (per site GAM config).
      // The eCPM card label says "USD equivalente" so the math must
      // match: BRL rows get divided by the live USD/BRL rate before
      // joining the sum. Without this the BRL revenues inflate the
      // numerator and the card overshoots the Lovable reference.
      const totals = rows.reduce((a, r: any) => {
        const cur = String(r.currency || "USD").toUpperCase();
        const native = Number(r.revenue_native ?? 0);
        const revUsd = cur === "BRL" ? native / fxRateForMetrics : native;
        return {
          impr: a.impr + Number(r.impressions ?? 0),
          meas: a.meas + Number(r.measurable_impressions ?? 0),
          view: a.view + Number(r.viewable_impressions ?? 0),
          revUsd: a.revUsd + revUsd,
        };
      }, { impr: 0, meas: 0, view: 0, revUsd: 0 });
      const currencies = new Set(rows.map((r: any) => String(r.currency || "USD").toUpperCase()).filter(Boolean));
      const distinctSites = new Set(rows.map((r: any) => String(r.site_id || "")).filter(Boolean));
      const viewability = totals.meas > 0 ? (totals.view / totals.meas) * 100 : 0;
      // ecpmNative is USD-normalized for the all-sites view; for a
      // single BRL site we convert back so the card shows BRL native.
      const singleBrl = currencies.size === 1 && currencies.has("BRL");
      const ecpmUsd = totals.impr > 0 ? (totals.revUsd / totals.impr) * 1000 : 0;
      const ecpmNative = singleBrl ? ecpmUsd * fxRateForMetrics : ecpmUsd;
      const currency = currencies.size === 1 ? [...currencies][0] : (currencies.size > 1 ? "MIXED" : "USD");
      return {
        viewability, ecpmNative, currency,
        impressions: totals.impr,
        siteCount: distinctSites.size,
      };
    },
    staleTime: 30_000,
    refetchInterval: 2 * 60_000,
  });

  // Receita REAL do GAM no range exato (sem ampliar lookback). Usado pra mostrar o total verdadeiro
  // do Ad Manager no card "Receita", mesmo quando parte das impressões não foi atribuída via UTM.
  const siteRealRevenueQuery = useQuery({
    queryKey: ["site-real-revenue", filters.siteId, range.from, range.to],
    queryFn: async () => {
      let q = supabase.from("site_metrics_daily")
        .select("revenue_native, currency, impressions, site_id")
        .gte("date", range.from).lte("date", range.to)
        .limit(5000);
      if (filters.siteId !== "all") q = q.eq("site_id", filters.siteId);
      const { data, error } = await q;
      if (error) throw error;
      const totals = (data ?? []).reduce((a, r: any) => {
        const cur = String(r.currency || "USD").toUpperCase();
        a.byCurrency[cur] = (a.byCurrency[cur] ?? 0) + Number(r.revenue_native ?? 0);
        a.impressions += Number(r.impressions ?? 0);
        return a;
      }, { byCurrency: {} as Record<string, number>, impressions: 0 });
      return totals;
    },
    staleTime: 30_000,
    refetchInterval: 5 * 60_000,
  });
  // Atribuição por site quando uma conta Ads serve N sites:
  // shareByCampaignSite[campaign][site] = % da receita GAM confirmada por placement daquele campaign que veio do site.
  // Usado para multiplicar spend / clicks / conv quando filtros.siteId !== "all".
  const siteShareQuery = useQuery({
    queryKey: ["site-share", range.from, range.to],
    queryFn: async () => {
      const { data: rows } = await supabase
        .from("gam_placement_revenue")
        .select("campaign_id, site_id, revenue_usd")
        .not("site_id", "is", null)
        .neq("campaign_id", "__aggregate__")
        .gte("date", range.from).lte("date", range.to)
        .limit(50000);
      const totalByCamp = new Map<string, number>();
      const bySite = new Map<string, Map<string, number>>();
      for (const r of rows ?? []) {
        const cid = String((r as any).campaign_id);
        const sid = String((r as any).site_id);
        const v = Number((r as any).revenue_usd) || 0;
        totalByCamp.set(cid, (totalByCamp.get(cid) ?? 0) + v);
        const inner = bySite.get(cid) ?? new Map<string, number>();
        inner.set(sid, (inner.get(sid) ?? 0) + v);
        bySite.set(cid, inner);
      }
      const share = new Map<string, Map<string, number>>();
      for (const [cid, inner] of bySite) {
        const total = totalByCamp.get(cid) ?? 0;
        if (total <= 0) continue;
        const m = new Map<string, number>();
        for (const [sid, v] of inner) m.set(sid, v / total);
        share.set(cid, m);
      }
      return share;
    },
    staleTime: 60_000,
  });

  // Aplica filtros aos dados crus antes de mandar para a engine
  const filtered = useMemo(() => {
    const selectedAccountIds = filters.googleAccountIds;
    const linkedAccountIds = new Set(
      filters.siteId === "all"
        ? []
        : data.links.filter((l) => l.site_id === filters.siteId).map((l) => l.google_account_id),
    );
    const matchAccount = (accountId?: string | null) =>
      selectedAccountIds.length === 0 || (accountId ? selectedAccountIds.includes(accountId) : false);
    const matchSiteAccount = (accountId?: string | null) =>
      filters.siteId === "all" || (accountId ? linkedAccountIds.has(accountId) : false);
    const matchCampaign = (cid: string, accountId?: string | null) =>
      (filters.campaignId === "all" || filters.campaignId === cid) &&
      matchAccount(accountId) && matchSiteAccount(accountId);

    // Mirror Lovable's filter exactly: an empty fromDate/toDate means
    // "no bound", so when the user hasn't picked a preset every row in
    // the 60-day fetch window flows through. The client compares both
    // dashboards side-by-side and the values must match — reverted from
    // the range-based clamp on 2026-06-11 per Julio's request.
    const inDateRange = (date: string) =>
      (!filters.fromDate || date >= filters.fromDate) &&
      (!filters.toDate || date <= filters.toDate);

    const campaigns: Campaign[] = data.campaigns.filter((c) => matchCampaign(c.campaign_id, c.google_account_id));

    const shareMap = siteShareQuery.data;
    const siteFiltered = filters.siteId !== "all";
    const campaignShare = (cid: string): number => {
      if (!siteFiltered) return 1;
      const inner = shareMap?.get(cid);
      if (!inner || inner.size <= 1) return 1; // sem split conhecido = 100% no site selecionado
      return inner.get(filters.siteId) ?? 0;
    };

    const metricsRaw = data.metrics.filter(
      (m) => matchCampaign(m.campaign_id, m.google_account_id) && inDateRange(m.date),
    );
    const metrics: DailyMetric[] = metricsRaw.map((m) => {
      const f = campaignShare(m.campaign_id);
      if (f === 1) return m;
      return {
        ...m,
        spend: Number(m.spend) * f,
        revenue: Number(m.revenue) * f,
        profit: Number(m.profit) * f,
        clicks: Math.round(Number(m.clicks) * f),
        conversions: Number(m.conversions) * f,
        impressions: Math.round(Number(m.impressions) * f),
      };
    });

    const placements: Placement[] = data.placements.filter((p) => {
      const cidOk = filters.campaignId === "all" || p.campaign_id === filters.campaignId;
      const siteOk = filters.siteId === "all" || p.site_id === filters.siteId
        || data.sites.find((s) => s.id === filters.siteId)?.name === p.site;
      return cidOk && siteOk && inDateRange(p.date);
    });

    return { campaigns, metrics, placements };
  }, [data.campaigns, data.metrics, data.placements, data.links, data.sites, filters, range.from, range.to, siteShareQuery.data]);

  const engine = useMemo(() => {
    if (!data.rules) return null;
    return evaluate({
      campaigns: filtered.campaigns,
      metrics: filtered.metrics,
      placements: filtered.placements,
      rules: data.rules,
      dataReadiness: data.dataReadiness,
    });
  }, [filtered, data.rules, data.dataReadiness]);

  // Persiste alertas gerados pela engine (só os novos, sem duplicar por título)
  useEffect(() => {
    if (!engine) return;
    const existingTitles = new Set(data.alerts.filter((a) => !a.acknowledged).map((a) => a.title));
    const newOnes = engine.alerts.filter((a) => !existingTitles.has(a.title));
    if (newOnes.length === 0) return;

    setEvaluating(true);
    data.persistEngineAlerts(newOnes).finally(() => setEvaluating(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine?.alerts.length]);

  const [syncing, setSyncing] = useState(false);
  // Cache: evita refazer GAM/Ads sync se já foi sincronizado há < 10min com os mesmos filtros.
  // Trocas de filtro rápidas (zapping) não estouram quota; botão "Atualizar" sempre força.
  const SYNC_CACHE_MS = 10 * 60_000;
  const lastSyncRef = useRef<{ key: string; at: number } | null>(null);

  const syncDashboardData = useCallback(async (nextFilters: DashboardFilters, opts?: { force?: boolean }) => {
    const defaultRange = (() => {
      const toIso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      const d = new Date();
      d.setDate(d.getDate() - 29);
      return { from: toIso(d), to: toIso(new Date()) };
    })();
    const from = nextFilters.fromDate || defaultRange.from;
    const to = nextFilters.toDate || defaultRange.to;
    const cacheKey = `${nextFilters.siteId}|${from}|${to}|${(nextFilters.googleAccountIds ?? []).join(",")}`;
    const now = Date.now();
    if (!opts?.force && lastSyncRef.current && lastSyncRef.current.key === cacheKey && (now - lastSyncRef.current.at) < SYNC_CACHE_MS) {
      // Cache hit — usa só dados do banco (refresh leve), sem chamar GAM/Ads.
      void data.refresh();
      return;
    }

    setSyncing(true);
    try {
      if (nextFilters.siteId === "all") {
        await allSites.syncAll(true);
      } else {
        await supabase.functions.invoke("site-auto-onboard", { body: { site_id: nextFilters.siteId, force: true } });
        toast({ title: "Sincronização em fila", description: "O site está atualizando em segundo plano; a tela continua usando os dados já salvos." });
      }
      lastSyncRef.current = { key: cacheKey, at: Date.now() };
      await data.refresh();
    } catch (e: any) {
      toast({ title: "Erro na sincronização", description: String(e?.message ?? e), variant: "destructive" });
    } finally {
      setSyncing(false);
    }
  }, [allSites, data]);

  const handleRefresh = async () => {
    await syncDashboardData(filters, { force: true });
  };

  const handleFilterChange = (nextFilters: DashboardFilters) => {
    setFilters(nextFilters);
    void data.refresh();
  };

  const handleAcknowledge = async (id: string) => {
    await data.acknowledgeAlert(id);
  };

  const queueAction = async (
    campaignId: string, action: "pause" | "increase_budget", reason: string,
  ) => {
    await data.queueAction(campaignId, action, reason);
    toast({
      title: action === "pause" ? "Pausa enfileirada" : "Aumento sugerido",
      description: "Ação registrada como pendente. Execução real entra na próxima fase.",
    });
  };

  const insertSampleData = async () => {
    await data.insertSampleData();
    toast({ title: "Dados de teste inseridos", description: "Inclui contas, sites e vínculos." });
  };

  const baseTotals = engine?.totals ?? { spend: 0, revenue: 0, profit: 0, roi: 0, roas: 0 };
  const usdBrl = fxQuery.data ?? 5;
  const extraPushUsd = extraRevQuery.data?.push ?? 0;
  const extraOtherUsd = extraRevQuery.data?.other ?? 0;
  const extraNetUsd = (extraPushUsd + extraOtherUsd) * NET_FACTOR;
  const extraNetBrl = extraNetUsd * usdBrl;

  // Receita REAL do GAM em BRL (independe do display). Inclui impressões SEM UTM.
  // Quando disponível, vira a base do ROI/lucro — assim o ROI reflete a verdade do Ad Manager.
  const realGamRevenueBrl = (() => {
    const byCur = siteRealRevenueQuery.data?.byCurrency ?? {};
    let total = 0;
    for (const [cur, val] of Object.entries(byCur)) {
      if (cur === "BRL") total += val;
      else total += val * usdBrl; // USD ou fallback
    }
    return total;
  })();
  const hasRealGam = realGamRevenueBrl > 0;
  // Se temos receita real do GAM, usamos ela (líquida) como base do ROI.
  // Caso contrário, fallback para receita atribuída via UTM (Google) + push/outras.
  const totalProfitBrl = hasRealGam
    ? realGamRevenueBrl * NET_FACTOR - baseTotals.spend
    : baseTotals.profit + extraNetBrl;
  const totalRevenueUsd = hasRealGam
    ? (realGamRevenueBrl * NET_FACTOR) / usdBrl
    : baseTotals.revenue + extraNetUsd;
  const totalRoi = baseTotals.spend > 0 ? (totalProfitBrl / baseTotals.spend) * 100 : 0;
  const totalRoas = baseTotals.spend > 0 ? (totalProfitBrl + baseTotals.spend) / baseTotals.spend : 0;
  const totals = {
    spend: baseTotals.spend,
    revenue: totalRevenueUsd,
    profit: totalProfitBrl,
    roi: totalRoi,
    roas: totalRoas,
  };
  const profitPositive = totals.profit >= 0;
  // Site selecionado: se o GAM do site é em BRL, exibimos a receita em BRL nativo
  // (o valor armazenado é USD-equivalent: dividido por FX na ingestão; multiplicar por FX devolve o BRL original)
  const selectedSite = filters.siteId !== "all"
    ? data.sites.find((s) => s.id === filters.siteId)
    : null;
  const isBrlSite = String(selectedSite?.gam_currency ?? "USD").toUpperCase() === "BRL";
  const revenueDisplay = isBrlSite ? totals.revenue * usdBrl : totals.revenue;
  const extraPushDisplay = isBrlSite ? extraPushUsd * NET_FACTOR * usdBrl : extraPushUsd * NET_FACTOR;
  const extraOtherDisplay = isBrlSite ? extraOtherUsd * NET_FACTOR * usdBrl : extraOtherUsd * NET_FACTOR;
  const fmtRevenue = (v: number) => isBrlSite ? fmtCurrency(v) : fmtUSD(v);
  // Debug: receita bruta a partir das métricas filtradas (antes do rev share)
  const grossRevenueUsd = filtered.metrics.reduce((acc, m) => acc + Number(m.revenue ?? 0), 0);
  const grossProfitBrl = filtered.metrics.reduce((acc, m) => acc + Number(m.profit ?? 0), 0);

  // Receita REAL do GAM (somando todas moedas convertidas pra BRL/USD do site).
  // Inclui impressões SEM tag UTM — o card principal deve mostrar a verdade do Ad Manager,
  // mesmo que ROI/lucro continuem usando só a parte atribuída a campanhas.
  const realGamRevenueDisplay = (isBrlSite ? realGamRevenueBrl : realGamRevenueBrl / usdBrl) * NET_FACTOR;
  // Receita "atribuída" antiga = só Google UTM + push/outras (sem impressões sem tag)
  const attributedRevenueUsd = (engine?.totals.revenue ?? 0) + extraNetUsd;
  const attributedRevenueDisplay = isBrlSite ? attributedRevenueUsd * usdBrl : attributedRevenueUsd;
  // Just the Google-UTM portion (separated out so the breakdown line shows
  // Google / push / outras / sem-UTM as 4 distinct components that sum to
  // realGamRevenueDisplay — the previous "(99%)" label was incoherent: it
  // labelled the combined attributed total but the displayed components
  // didn't add up to the card. Julio flagged this on both dashboards.
  const googleAttributedDisplay = isBrlSite
    ? (engine?.totals.revenue ?? 0) * usdBrl
    : (engine?.totals.revenue ?? 0);
  // "sem UTM" = whatever the Ad Manager booked that no campaign UTM claimed.
  // Floor at 0 — small rounding can flip it slightly negative.
  const untaggedRevenueDisplay = Math.max(
    0,
    realGamRevenueDisplay - googleAttributedDisplay - extraPushDisplay - extraOtherDisplay,
  );
  const untaggedPct = realGamRevenueDisplay > 0
    ? (untaggedRevenueDisplay / realGamRevenueDisplay) * 100
    : 0;

  return (
    <div className="min-h-screen bg-background">
      <header className="border-b border-border bg-card/60 backdrop-blur-sm sticky top-0 z-10">
        <div className="w-full flex flex-col md:flex-row md:items-center md:justify-between gap-2 py-2 px-4">
          <div className="flex items-center gap-3">
            <div className="h-9 w-9 rounded-lg bg-gradient-primary flex items-center justify-center shadow-glow">
              <BarChart3 className="h-4 w-4 text-primary-foreground" />
            </div>
            <div>
              <h1 className="text-lg font-bold tracking-tight leading-tight">Arbitrage Engine</h1>
              {filters.siteId !== "all" && (
                <p className="text-xs text-muted-foreground leading-tight">
                  site={selectedSite?.name ?? filters.siteId.slice(0, 8)} • {filtered.campaigns.length} camp · {filtered.placements.length} place
                </p>
              )}
            </div>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <GlobalSiteSelector
              sites={data.sites}
              links={data.links}
              onChange={(siteId) => {
                const linked = siteId === "all"
                  ? []
                  : data.links.filter((l) => l.site_id === siteId).map((l) => l.google_account_id);
                handleFilterChange({ ...filters, siteId, googleAccountIds: linked });
              }}
            />
            <Button variant="outline" size="sm" onClick={insertSampleData} className="gap-2">
              <Plus className="h-4 w-4" /> Dados de teste
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => { void allSites.syncAll(true); }}
              disabled={!allSites.totalCount || allSites.processingCount > 0}
              className="gap-2"
              title="Sincroniza todos os sites"
            >
              <RefreshCw className={allSites.processingCount > 0 ? "h-4 w-4 animate-spin" : "h-4 w-4"} />
              Sincronizar todos os sites
              {allSites.processingCount > 0 && (
                <Badge variant="secondary" className="ml-1">
                  {allSites.processingCount}/{allSites.totalCount}
                </Badge>
              )}
            </Button>
            <Button variant="outline" size="sm" onClick={syncCampaignsNow} disabled={syncingCampaigns} className="gap-2" title="Busca campanhas novas no Google Ads e atualiza a lista">
              <RefreshCw className={syncingCampaigns ? "h-4 w-4 animate-spin" : "h-4 w-4"} />
              {syncingCampaigns ? "Sincronizando campanhas…" : "Sincronizar campanhas"}
            </Button>
            <Button variant="outline" size="sm" onClick={handleRefresh} disabled={syncing} className="gap-2">
              <RefreshCw className={syncing || evaluating ? "h-4 w-4 animate-spin" : "h-4 w-4"} />
              {syncing ? "Sincronizando…" : "Atualizar"}
            </Button>
            <div className="h-6 w-px bg-border mx-1 hidden md:block" aria-hidden />
            <span
              className="text-xs text-muted-foreground max-w-[220px] truncate"
              title={data.isGuest ? "modo livre" : (user?.email ?? "—")}
            >
              {data.isGuest ? "modo livre" : (user?.email ?? "—")}
            </span>
            <Button
              variant="outline"
              size="sm"
              onClick={async () => {
                await signOut();
                toast({ title: "Sessão encerrada" });
                // RequireAuth detects the cleared session via onAuthStateChange
                // and redirects to /auth — no manual navigation needed.
              }}
              className="gap-2 text-muted-foreground hover:text-foreground"
              title="Encerrar sessão"
            >
              <LogOut className="h-4 w-4" />
              Sair
            </Button>
          </div>

        </div>
      </header>

      <main>
        <Tabs defaultValue="dashboard">
          {/* Two-column layout: sidebar flush against the viewport's left edge
              on lg+ (full height, sticky under the header), top-stacked nav on
              smaller screens. TabsContent occupies the right column with the
              standard container padding so the content stays readable. */}
          <div className="flex flex-col lg:flex-row">
            <aside className="lg:w-56 lg:shrink-0 lg:sticky lg:top-[52px] lg:self-start lg:h-[calc(100vh-52px)] lg:overflow-y-auto border-b lg:border-b-0 lg:border-r border-border bg-card/40">
              <TabsList className="flex flex-col h-auto w-full items-stretch gap-1 p-3 bg-transparent border-0 rounded-none">
                <TabsTrigger value="dashboard" className="justify-start gap-2 w-full">
                  <LayoutDashboard className="h-4 w-4" /> Dashboard
                </TabsTrigger>
                <TabsTrigger value="calendar" className="justify-start gap-2 w-full">
                  <CalendarDays className="h-4 w-4" /> Calendário
                </TabsTrigger>
                <TabsTrigger value="integrations" className="justify-start gap-2 w-full">
                  <Plug className="h-4 w-4" /> Integrações
                </TabsTrigger>
                <TabsTrigger value="placements" className="justify-start gap-2 w-full">
                  <MapPin className="h-4 w-4" /> Placements
                </TabsTrigger>
                <TabsTrigger value="funnel" className="justify-start gap-2 w-full">
                  <BarChart3 className="h-4 w-4" /> Funil
                </TabsTrigger>
                <TabsTrigger value="countries" className="justify-start gap-2 w-full">
                  <Globe className="h-4 w-4" /> Países
                </TabsTrigger>
                <TabsTrigger value="creatives" className="justify-start gap-2 w-full">
                  <Sparkles className="h-4 w-4" /> Criativos
                </TabsTrigger>
                <TabsTrigger value="retention" className="justify-start gap-2 w-full">
                  <Repeat className="h-4 w-4" /> Retenção / Push
                </TabsTrigger>
                <TabsTrigger value="automation" className="justify-start gap-2 w-full">
                  <Bot className="h-4 w-4" /> Automação
                </TabsTrigger>
                <TabsTrigger value="scale-unlock" className="justify-start gap-2 w-full">
                  <Rocket className="h-4 w-4" /> Destravar Escala
                </TabsTrigger>
                <TabsTrigger value="migration" className="justify-start gap-2 w-full">
                  <Repeat className="h-4 w-4" /> Migração
                </TabsTrigger>
                <TabsTrigger value="rules" className="justify-start gap-2 w-full">
                  <Settings className="h-4 w-4" /> Regras
                </TabsTrigger>
                <TabsTrigger value="history" className="justify-start gap-2 w-full">
                  <History className="h-4 w-4" /> Histórico
                </TabsTrigger>
                {isAdmin && (
                  <TabsTrigger value="super-admin" className="justify-start gap-2 w-full">
                    <ShieldCheck className="h-4 w-4" /> Super Adm
                  </TabsTrigger>
                )}
              </TabsList>
            </aside>

            <div className="flex-1 min-w-0 container py-6 space-y-6">

          <TabsContent value="dashboard" className="space-y-6 mt-0">
            <DashboardErrorBoundary tabName="Dashboard">
            <FilterBar
              filters={filters}
              onChange={handleFilterChange}
              googleAccounts={data.googleAccounts}
              sites={data.sites}
              campaigns={data.campaigns}
              links={data.links}
            />

            {(() => {
              const fmtFresh = (iso: string | null) => {
                if (!iso) return "—";
                const d = new Date(iso);
                const sameDay = d.toDateString() === new Date().toDateString();
                return sameDay
                  ? `hoje ${d.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}`
                  : d.toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
              };
              const adsAt = adsFreshnessQuery.data ?? null;
              const gamInfo = gamFreshnessQuery.data;
              return (
                <div className="rounded-lg border border-border bg-card/40 px-3 py-2 flex flex-wrap items-center gap-x-6 gap-y-1 text-xs">
                  <div className="flex items-center gap-1.5">
                    <span className="h-2 w-2 rounded-full bg-primary" />
                    <span className="text-muted-foreground">Google Ads atualizado:</span>
                    <span className="font-mono font-medium">{fmtFresh(adsAt)}</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="h-2 w-2 rounded-full bg-success" />
                    <span className="font-mono font-medium">
                      {gamFreshnessQuery.isLoading ? "Verificando GAM…" : (gamInfo?.label ?? "Ad Manager: —")}
                    </span>
                    {gamInfo?.date && <span className="text-muted-foreground">({gamInfo.date})</span>}
                  </div>
                  {/* Visible signal that the background cron is feeding fresh
                      data every ~20 min, so the operator knows they don't
                      need to keep clicking "Atualizar". */}
                  <div className="flex items-center gap-1.5 ml-auto">
                    <span className="h-2 w-2 rounded-full bg-emerald-500 animate-pulse" />
                    <span className="text-emerald-600 dark:text-emerald-400">Auto-sincronização ativa (~20 min)</span>
                  </div>
                </div>
              );
            })()}

            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="outline">Receita líquida (rev share {(REV_SHARE_PCT * 100).toFixed(1)}%)</Badge>
              <Badge variant="outline">{isBrlSite ? "BRL nativo (GAM)" : "USD nativo (GAM)"}</Badge>
              {presetFromRange(filters.fromDate, filters.toDate) === "today" && (
                <Badge variant="secondary">Hoje: GAM pode atrasar — exibindo último dado disponível</Badge>
              )}
              {totals.revenue === 0 && (
                <Badge variant="secondary">Sem receita do GAM no período</Badge>
              )}
              <Button variant="ghost" size="sm" onClick={() => setShowDebug((v) => !v)} className="ml-auto h-7">
                {showDebug ? "Ocultar debug" : "Mostrar debug"}
              </Button>
            </div>

            {showDebug && (
              <div className="rounded-lg border border-dashed border-border bg-muted/30 p-4 text-xs font-mono space-y-1">
                <div>gross_revenue_usd: <b>{grossRevenueUsd.toFixed(6)}</b></div>
                <div>net_revenue_usd  : <b>{totals.revenue.toFixed(6)}</b> (× {(1 - REV_SHARE_PCT).toFixed(3)})</div>
                <div>gross_profit_brl : <b>{grossProfitBrl.toFixed(2)}</b></div>
                <div>net_profit_brl   : <b>{totals.profit.toFixed(2)}</b></div>
                <div>spend_brl        : <b>{totals.spend.toFixed(2)}</b></div>
                <div>roi              : <b>{totals.roi.toFixed(2)}%</b> · roas <b>{totals.roas.toFixed(2)}x</b></div>
                <div>fx_usd_brl       : <b>{usdBrl.toFixed(4)}</b> · site_currency: <b>{selectedSite?.gam_currency ?? "—"}</b> · override: <b>{String((selectedSite as any)?.gam_currency_override ?? false)}</b></div>
                <div>campaigns: {engine?.aggregates.length ?? 0} · metrics rows: {filtered.metrics.length} · placements: {filtered.placements.length}</div>
              </div>
            )}

            {filters.siteId !== "all" && (
              <SiteSyncBanner siteId={filters.siteId} siteName={selectedSite?.name} />
            )}

            {/* Métricas */}
            <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              <MetricCard
                label="Gasto (Google Ads)"
                value={fmtCurrency(totals.spend)}
                icon={Wallet}
                hint={`${engine?.aggregates.length ?? 0} campanha(s) · BRL`}
              />
              <MetricCard
                label="Receita (Ad Manager)"
                value={fmtRevenue(realGamRevenueDisplay > 0 ? realGamRevenueDisplay : attributedRevenueDisplay)}
                icon={DollarSign}
                variant="primary"
                hint={
                  // Match Lovable's hint format byte-for-byte so the
                  // client comparing the two dashboards sees identical
                  // strings. Lovable shows: Atribuído ao Google Ads: $X
                  // (Y%) · push · outras — no "sem UTM" component.
                  realGamRevenueDisplay === 0 && attributedRevenueDisplay === 0
                    ? `${isBrlSite ? "BRL" : "USD"} nativo · Sem dados ainda do GAM (pode levar algumas horas)`
                    : realGamRevenueDisplay > 0
                      ? `Atribuído ao Google Ads: ${fmtRevenue(attributedRevenueDisplay)} (${(realGamRevenueDisplay > 0 ? (attributedRevenueDisplay / realGamRevenueDisplay) * 100 : 0).toFixed(0)}%) · push ${fmtRevenue(extraPushDisplay)} · outras ${fmtRevenue(extraOtherDisplay)}`
                      : `Google + Push + Outras · push ${fmtRevenue(extraPushDisplay)} · outras ${fmtRevenue(extraOtherDisplay)}`
                }
              />
              <MetricCard
                label="Lucro"
                value={fmtCurrency(totals.profit)}
                icon={profitPositive ? TrendingUp : TrendingDown}
                variant={profitPositive ? "success" : "danger"}
                hint="BRL (receita convertida)"
              />
              <MetricCard
                label="ROI / ROAS"
                value={fmtPercent(totals.roi)}
                icon={profitPositive ? TrendingUp : TrendingDown}
                variant={profitPositive ? "success" : "danger"}
                hint={`ROAS ${totals.roas.toFixed(2)}x`}
              />
            </section>

            {siteMetricsQuery.data && (
              <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                <MetricCard
                  label="Viewability (GAM)"
                  value={`${siteMetricsQuery.data.viewability.toFixed(1)}%`}
                  icon={BarChart3}
                  hint="Active View · viewable / measurable"
                />
                <MetricCard
                  label="eCPM (GAM)"
                  value={
                    siteMetricsQuery.data.currency === "BRL"
                      ? fmtCurrency(siteMetricsQuery.data.ecpmNative)
                      : fmtUSD(siteMetricsQuery.data.ecpmNative)
                  }
                  icon={DollarSign}
                  hint={
                    // Matches Lovable: across all sites the eCPM is an
                    // aggregate of mixed currencies normalized to USD, so
                    // the label reads "equivalente" rather than "nativo".
                    filters.siteId === "all"
                      ? `USD equivalente · ${siteMetricsQuery.data.impressions.toLocaleString("pt-BR")} impressões`
                      : `${siteMetricsQuery.data.currency} nativo · ${siteMetricsQuery.data.impressions.toLocaleString("pt-BR")} impressões`
                  }
                />
                <MetricCard
                  label="Moeda base"
                  value={
                    // Lovable shows "Misto" whenever site=all, regardless of
                    // whether the underlying networks are all USD or really
                    // mixed — because the dashboard always mixes USD GAM
                    // revenue with BRL Google Ads spend at the all-sites
                    // level. Match that behaviour byte-for-byte.
                    filters.siteId === "all"
                      ? "Misto"
                      : (selectedSite?.gam_currency ?? "BRL")
                  }
                  icon={Globe}
                  hint={
                    filters.siteId === "all"
                      ? `Todos os sites · taxa USD→BRL ${usdBrl.toFixed(4)}`
                      : `Original: ${selectedSite?.gam_currency ?? "USD"} · taxa USD→BRL ${usdBrl.toFixed(4)}`
                  }
                />
                <MetricCard
                  label="Site"
                  value={
                    filters.siteId === "all"
                      ? "Todos"
                      : (selectedSite?.name ?? "—")
                  }
                  icon={MapPin}
                  hint={
                    // Count from the sites table (total sites the user
                    // owns), not from site_metrics_daily distinct rows —
                    // the latter only includes sites with GAM revenue yet.
                    filters.siteId === "all"
                      ? `${data.sites.length} site${data.sites.length === 1 ? "" : "s"}`
                      : (selectedSite?.domain ?? "")
                  }
                />
              </section>
            )}
            <section className="grid grid-cols-1 lg:grid-cols-3 gap-4">
              <div className="lg:col-span-2">
                <RoiChart metrics={filtered.metrics} />
              </div>
              <AlertsPanel alerts={data.alerts} onAcknowledge={handleAcknowledge} />
            </section>

            {/* Linha 3: rankings */}
            <section className="grid grid-cols-1 lg:grid-cols-3 gap-4">
              <CampaignsRanking campaigns={engine?.aggregates ?? []} variant="best" />
              <CampaignsRanking campaigns={engine?.aggregates ?? []} variant="worst" />
              <PlacementsRanking placements={engine?.placementAggregates ?? []} />
            </section>

            {/* Visão por segmento */}
            <section className="space-y-3">
              <h2 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground">
                Análise por segmento
              </h2>
              <SegmentTabs
                aggregates={engine?.aggregates ?? []}
                placements={engine?.placementAggregates ?? []}
                metrics={filtered.metrics}
                rawPlacements={filtered.placements}
                googleAccounts={data.googleAccounts}
                sites={data.sites}
                links={data.links}
              />
            </section>

            {/* Tabela de campanhas */}
            <section className="space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground">
                  Campanhas
                </h2>
                <span className="text-xs text-muted-foreground">
                  {engine?.aggregates.length ?? 0} resultado(s)
                </span>
              </div>
              <CampaignsTable
                campaigns={engine?.aggregates ?? []}
                downAccountIds={new Set(
                  (data.googleAccounts ?? [])
                    .filter((a) => a.status === "suspended" || a.status === "canceled")
                    .map((a) => a.id)
                )}
                onPause={(id) => queueAction(id, "pause", "Ação manual")}
                onBoost={(id) => queueAction(id, "increase_budget", "Ação manual")}
                onRefresh={data.refresh}
              />
            </section>
            </DashboardErrorBoundary>
          </TabsContent>

          <TabsContent value="calendar" className="mt-0">
            <DashboardErrorBoundary tabName="Calendário">
              <FinancialCalendarTab />
            </DashboardErrorBoundary>
          </TabsContent>

          <TabsContent value="integrations" className="mt-0">
            <DashboardErrorBoundary tabName="Integrações">
              <IntegrationsPanel
                googleAccounts={data.googleAccounts}
                gamAccounts={data.gamAccounts}
                sites={data.sites}
                links={data.links}
                isGuest={data.isGuest}
                onAddGoogleAccount={data.addGoogleAccount}
                onRemoveGoogleAccount={data.removeGoogleAccount}
                onAddGamAccount={data.addGamAccount}
                onRemoveGamAccount={data.removeGamAccount}
                onAddSite={data.addSite}
                onRemoveSite={data.removeSite}
                onAddLink={data.addLink}
                onRemoveLink={data.removeLink}
                onRefresh={data.refresh}
              />
            </DashboardErrorBoundary>
          </TabsContent>

          <TabsContent value="placements" className="mt-0">
            <DashboardErrorBoundary tabName="Placements">
              <PlacementsTab
                campaigns={data.campaigns}
                googleAccounts={data.googleAccounts}
                fxUsdBrl={usdBrl}
              />
            </DashboardErrorBoundary>
          </TabsContent>

          <TabsContent value="funnel" className="mt-0 space-y-6">
            <DashboardErrorBoundary tabName="Funil">
              <SmartFunnelPanel />
              <PlacementFunnelTab fxUsdBrl={usdBrl} />
            </DashboardErrorBoundary>
          </TabsContent>

          <TabsContent value="countries" className="mt-0">
            <DashboardErrorBoundary tabName="Países">
              <CountriesTab fxUsdBrl={usdBrl} />
            </DashboardErrorBoundary>
          </TabsContent>

          <TabsContent value="creatives" className="mt-0">
            <DashboardErrorBoundary tabName="Criativos">
              <CreativesTab fxUsdBrl={usdBrl} />
            </DashboardErrorBoundary>
          </TabsContent>

          <TabsContent value="retention" className="mt-0">
            <DashboardErrorBoundary tabName="Retenção / Push">
              <RetentionTab campaigns={data.campaigns} />
            </DashboardErrorBoundary>
          </TabsContent>

          <TabsContent value="automation" className="mt-0">
            <DashboardErrorBoundary tabName="Automação">
              <AutomationTab />
            </DashboardErrorBoundary>
          </TabsContent>

          <TabsContent value="scale-unlock" className="mt-0">
            <DashboardErrorBoundary tabName="Destravar Escala">
              <ScaleUnlockTab />
            </DashboardErrorBoundary>
          </TabsContent>

          <TabsContent value="migration" className="mt-0">
            <DashboardErrorBoundary tabName="Migração">
              <MigrationTab />
            </DashboardErrorBoundary>
          </TabsContent>

          <TabsContent value="rules" className="mt-0">
            <DashboardErrorBoundary tabName="Regras">
              <RulesPanel rules={data.rules} onSave={data.saveRules} />
            </DashboardErrorBoundary>
          </TabsContent>

          <TabsContent value="history" className="mt-0">
            <DashboardErrorBoundary tabName="Histórico">
              <HistoryTab />
            </DashboardErrorBoundary>
          </TabsContent>
          {isAdmin && (
            <TabsContent value="super-admin" className="mt-0">
              <DashboardErrorBoundary tabName="Super Adm">
                <SuperAdminTab />
              </DashboardErrorBoundary>
            </TabsContent>
          )}
            </div>
          </div>
        </Tabs>
      </main>
    </div>
  );
};

export default Index;
