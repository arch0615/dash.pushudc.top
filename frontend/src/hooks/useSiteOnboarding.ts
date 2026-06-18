import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";

export type SiteSyncStatus = "idle" | "processing" | "completed" | "failed";

export interface SiteSyncState {
  status: SiteSyncStatus;
  error: string | null;
  startedAt: string | null;
  lastFullSyncAt: string | null;
  hasAdsLink: boolean;
  hasGamLink: boolean;
}

/** Lê o estado de sincronização do site e só roda sync quando o usuário pedir. */
export function useSiteOnboarding(siteId: string) {
  const qc = useQueryClient();
  const [trigger, setTrigger] = useState(0);

  const query = useQuery({
    queryKey: ["site-sync-state", siteId, trigger],
    enabled: siteId !== "all" && !!siteId,
    queryFn: async (): Promise<SiteSyncState | null> => {
      const { data: site } = await supabase
        .from("sites")
        .select("id, sync_status, sync_error, sync_started_at, last_full_sync_at, gam_account_id, network_code")
        .eq("id", siteId)
        .maybeSingle();
      if (!site) return null;
      const { count: adsLinks } = await supabase
        .from("account_site_links")
        .select("id", { count: "exact", head: true })
        .eq("site_id", siteId);
      // Auto-recover stale 'processing'. The backend's auto-onboard worker
      // has a 110s budget — anything still flagged as 'processing' after
      // 4 min lost the race (Node restart, Lovable timeout cascade, etc.)
      // and the status never got cleared. Reporting that as 'processing'
      // to the UI traps users in an infinite spinner — Julio's complaint
      // on 2026-06-12 ("demorando mt pra atualizar") was sites stuck
      // here for HOURS. Treat them as completed for display purposes;
      // the user can click "Sincronizar dados do site" to re-trigger
      // when they actually want fresh data.
      const rawStatus = (site.sync_status as SiteSyncStatus) ?? "idle";
      const startedAt = site.sync_started_at;
      const stalledThresholdMs = 4 * 60_000;
      const isStaleProcessing =
        rawStatus === "processing" &&
        startedAt &&
        Date.now() - new Date(startedAt).getTime() > stalledThresholdMs;
      const status = isStaleProcessing ? "completed" : rawStatus;
      return {
        status,
        error: site.sync_error ?? null,
        startedAt: site.sync_started_at ?? null,
        lastFullSyncAt: site.last_full_sync_at ?? null,
        hasAdsLink: (adsLinks ?? 0) > 0,
        // GAM é acessado via network_code + service account JSON (não usa gam_account_id por usuário).
        hasGamLink: !!site.network_code || !!site.gam_account_id,
      };
    },
    // Poll while it's genuinely processing (within the 4-min window).
    // Once the 4-min stale guard kicks in, the polling stops naturally
    // because the displayed status is no longer 'processing'.
    refetchInterval: (q) => (q.state.data?.status === "processing" ? 5_000 : false),
    staleTime: 5_000,
  });

  // Atualiza consultas dependentes quando uma sincronização em background termina.
  useEffect(() => {
    if (siteId === "all" || !query.data) return;
    const s = query.data;
    if (s.status === "completed") {
      qc.invalidateQueries({ queryKey: ["dashboard"] });
      qc.invalidateQueries({ queryKey: ["site-metrics-daily"] });
      qc.invalidateQueries({ queryKey: ["gam-freshness"] });
      qc.invalidateQueries({ queryKey: ["retention"] });
      qc.invalidateQueries({ queryKey: ["extra-revenue"] });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [siteId, query.data?.status, query.data?.lastFullSyncAt, query.data?.hasAdsLink]);

  const refresh = async (force = false) => {
    await runOnboarding(siteId, force);
    setTrigger((t) => t + 1);
  };

  return { state: query.data ?? null, isLoading: query.isLoading, refresh };
}

async function runOnboarding(siteId: string, force: boolean) {
  try {
    await supabase.functions.invoke("site-auto-onboard", { body: { site_id: siteId, force } });
  } catch (e) {
    console.error("[site-auto-onboard] invoke error", e);
  }
}
