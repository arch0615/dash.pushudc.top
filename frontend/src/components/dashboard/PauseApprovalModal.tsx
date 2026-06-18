import { useEffect, useState } from "react";
import { AlertTriangle, Ban, Loader2, Pause, RefreshCw, ShieldCheck } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { toast } from "@/hooks/use-toast";
import { supabase } from "@/integrations/supabase/client";

// Pre-pause approval queue. Campaigns flagged by the automation engine land
// here with auto_pause_state = 'awaiting_approval' before any Google Ads API
// call is made. The operator either approves (→ actually paused, enters the
// existing 48h pending_review flow) or skips (→ state cleared, engine will
// re-evaluate on the next run).

interface ApprovalRow {
  id: string;
  campaign_id: string;
  google_account_id: string;
  site_id: string;
  auto_paused_reason: string | null;
  auto_pause_snapshot: Record<string, unknown> | null;
}

interface CampaignMeta {
  campaign_id: string;
  name: string | null;
}

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  siteId?: string;
  onCountChange?: (count: number) => void;
}

export function PauseApprovalModal({ open, onOpenChange, siteId, onCountChange }: Props) {
  const [rows, setRows] = useState<ApprovalRow[] | null>(null);
  const [campNames, setCampNames] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<Record<string, "pause" | "skip" | null>>({});
  const [refreshing, setRefreshing] = useState(false);

  const load = async () => {
    setRefreshing(true);
    try {
      let q = supabase
        .from("campaign_automation")
        .select("id, campaign_id, google_account_id, site_id, auto_paused_reason, auto_pause_snapshot")
        .eq("auto_pause_state", "awaiting_approval")
        .order("updated_at", { ascending: false })
        .limit(100);
      if (siteId && siteId !== "all") q = q.eq("site_id", siteId);
      const { data, error } = await q;
      if (error) throw error;
      const list = (data ?? []) as unknown as ApprovalRow[];
      setRows(list);
      onCountChange?.(list.length);
      const ids = [...new Set(list.map((r) => r.campaign_id))];
      if (ids.length) {
        const { data: camps } = await supabase
          .from("campaigns")
          .select("campaign_id, name")
          .in("campaign_id", ids);
        const map: Record<string, string> = {};
        for (const c of (camps ?? []) as CampaignMeta[]) {
          if (c.name) map[c.campaign_id] = c.name;
        }
        setCampNames(map);
      }
    } catch (e: any) {
      toast({ title: "Erro ao carregar aprovações", description: String(e?.message ?? e), variant: "destructive" });
    } finally {
      setRefreshing(false);
    }
  };

  // Load when modal opens or siteId changes
  useEffect(() => {
    if (open) void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, siteId]);

  // Also do an initial count load so the badge shows up even when modal is closed
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [siteId]);

  const approvePause = async (row: ApprovalRow) => {
    setBusy((b) => ({ ...b, [row.id]: "pause" }));
    try {
      const { data, error } = await supabase.functions.invoke("google-ads-mutate", {
        body: {
          action: "set_status",
          status: "PAUSED",
          campaign_id: row.campaign_id,
          google_account_id: row.google_account_id,
          site_id: row.site_id,
        },
      });
      if (error) throw error;
      if ((data as any)?.error) throw new Error((data as any).error);

      const now = new Date().toISOString();
      const reviewAt = new Date(Date.now() + 48 * 3_600_000).toISOString();
      await (supabase.from("campaign_automation") as any)
        .update({
          auto_pause_state: "pending_review",
          auto_paused_at: now,
          auto_pause_review_at: reviewAt,
          lifecycle_status: "paused",
          last_action: "pause",
          last_action_date: now,
        })
        .eq("id", row.id);

      const uid = (await supabase.auth.getUser()).data.user?.id ?? null;
      await supabase.from("automation_logs").insert({
        user_id: uid,
        site_id: row.site_id,
        google_account_id: row.google_account_id,
        campaign_id: row.campaign_id,
        action: "pause",
        reason: "Operador aprovou a pausa pela tela de aprovação.",
        decision: "executed",
        payload: { source: "manual_approval", queued_reason: row.auto_paused_reason },
      } as any);

      toast({
        title: "Campanha pausada",
        description: `${campNames[row.campaign_id] ?? row.campaign_id} foi pausada. A automação retoma em 48h se as métricas melhorarem.`,
      });
      await load();
    } catch (e: any) {
      toast({ title: "Falha ao pausar", description: String(e?.message ?? e), variant: "destructive" });
    } finally {
      setBusy((b) => ({ ...b, [row.id]: null }));
    }
  };

  const skipPause = async (row: ApprovalRow) => {
    setBusy((b) => ({ ...b, [row.id]: "skip" }));
    try {
      await (supabase.from("campaign_automation") as any)
        .update({
          auto_pause_state: null,
          auto_paused_reason: null,
          auto_pause_snapshot: null,
        })
        .eq("id", row.id);

      const uid = (await supabase.auth.getUser()).data.user?.id ?? null;
      await supabase.from("automation_logs").insert({
        user_id: uid,
        site_id: row.site_id,
        google_account_id: row.google_account_id,
        campaign_id: row.campaign_id,
        action: "skip_pause",
        reason: "Operador optou por não pausar a campanha.",
        decision: "executed",
        payload: { source: "manual_skip", queued_reason: row.auto_paused_reason },
      } as any);

      toast({
        title: "Pausa ignorada",
        description: `${campNames[row.campaign_id] ?? row.campaign_id} continuará rodando.`,
      });
      await load();
    } catch (e: any) {
      toast({ title: "Erro", description: String(e?.message ?? e), variant: "destructive" });
    } finally {
      setBusy((b) => ({ ...b, [row.id]: null }));
    }
  };

  const fmtMotivo = (snap: Record<string, unknown> | null, reason: string | null): string => {
    if (snap) {
      const parts: string[] = [];
      if (snap.roi != null) {
        const days = snap.days_evaluated ? `${snap.days_evaluated}d` : "";
        parts.push(`ROI${days}=${Number(snap.roi).toFixed(1)}%`);
      }
      if (snap.delivery != null) parts.push(`delivery=${Math.round(Number(snap.delivery) * 100)}%`);
      if (snap.roi_today != null) parts.push(`conv=${Number(snap.roi_today).toFixed(1)}%`);
      if (parts.length) return `Proteção: ${parts.join(" | ")}`;
    }
    return reason ?? "—";
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl max-h-[80vh] flex flex-col">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <AlertTriangle className="h-5 w-5 text-warning" />
            Aprovar pausas automáticas
          </DialogTitle>
          <DialogDescription>
            Nenhuma campanha será desativada automaticamente sem sua aprovação aqui.
          </DialogDescription>
        </DialogHeader>

        <div className="flex items-center justify-between mb-1">
          {rows !== null && rows.length > 0 && (
            <Badge className="bg-warning/15 text-warning border-warning/30">
              {rows.length} aguardando aprovação
            </Badge>
          )}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void load()}
            disabled={refreshing}
            className="gap-1.5 h-8 ml-auto"
          >
            <RefreshCw className={refreshing ? "h-3.5 w-3.5 animate-spin" : "h-3.5 w-3.5"} />
          </Button>
        </div>

        <div className="overflow-y-auto flex-1">
          {rows === null ? (
            <div className="flex items-center justify-center py-12 text-muted-foreground text-sm gap-2">
              <Loader2 className="h-4 w-4 animate-spin" /> Carregando…
            </div>
          ) : rows.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-12 text-muted-foreground text-sm gap-2">
              <ShieldCheck className="h-8 w-8 text-success" />
              <span>Nenhuma campanha aguardando aprovação.</span>
            </div>
          ) : (
            <div className="rounded-lg border border-border overflow-hidden">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Campanha</TableHead>
                    <TableHead>Motivo</TableHead>
                    <TableHead className="text-right w-[200px]">Ação</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((r) => (
                    <TableRow key={r.id}>
                      <TableCell className="font-medium">
                        <div className="font-medium truncate max-w-[220px]" title={campNames[r.campaign_id] ?? r.campaign_id}>
                          {campNames[r.campaign_id] ?? r.campaign_id}
                        </div>
                        <div className="text-[11px] text-muted-foreground font-mono">{r.campaign_id}</div>
                      </TableCell>
                      <TableCell className="text-xs max-w-[300px]">
                        <span
                          className="text-warning font-medium line-clamp-3"
                          title={r.auto_paused_reason ?? ""}
                        >
                          {fmtMotivo(r.auto_pause_snapshot as any, r.auto_paused_reason)}
                        </span>
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="flex justify-end gap-2">
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => void skipPause(r)}
                            disabled={!!busy[r.id]}
                            className="gap-1.5 h-8"
                          >
                            {busy[r.id] === "skip" ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Ban className="h-3.5 w-3.5" />
                            )}
                            Não pausar
                          </Button>
                          <Button
                            size="sm"
                            onClick={() => void approvePause(r)}
                            disabled={!!busy[r.id]}
                            className="gap-1.5 h-8 bg-destructive hover:bg-destructive/90"
                          >
                            {busy[r.id] === "pause" ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Pause className="h-3.5 w-3.5" />
                            )}
                            Pausar
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
