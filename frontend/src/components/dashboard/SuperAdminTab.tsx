// Super Admin — manage the team of employees who share this admin's data.
// Backed by /functions/v1/team (GET list, POST create, PATCH update, DELETE)
// implemented in backend/src/edge/team.js.
//
// Roles model (deliberately simple — Julio asked for "add people," not RBAC):
//   - Admin: anyone whose auth.users row isn't registered as someone's
//     employee. Sees everything, can invite/edit/remove employees.
//   - Employee: has a team_members row pointing at them; their JWT carries
//     allowed_site_ids so REST queries auto-scope to those sites only.
//
// The tab itself is gated on `is_admin` in Index.tsx — employees never see
// the trigger or the route. Still, every endpoint re-checks server-side, so
// the gating is UX polish, not a security boundary.

import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  ShieldCheck, UserPlus, Pencil, Trash2, Loader2, RefreshCw, Users, Mail, Globe,
} from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { toast } from "@/components/ui/use-toast";
import { supabase } from "@/integrations/supabase/client";

interface Member {
  id: string;
  display_name: string | null;
  email: string;
  created_at: string;
  site_ids: string[];
}

interface Site {
  id: string;
  name: string;
}

// supabase.functions.invoke is POST-only; we need GET/PATCH/DELETE too, so
// use a small fetch helper that copies the access_token into Authorization.
// Same pattern used in MigrationTab.tsx and AttachHtml5Button.tsx.
async function teamFetch<T = unknown>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const sess = (await supabase.auth.getSession()).data.session;
  const url = `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/team${path}`;
  const r = await fetch(url, {
    ...init,
    headers: {
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      Authorization: `Bearer ${sess?.access_token ?? ""}`,
      ...(init.headers || {}),
    },
  });
  const body = (await r.json().catch(() => ({}))) as any;
  if (!r.ok) {
    const msg = body?.error || `HTTP ${r.status}`;
    throw new Error(msg);
  }
  return body as T;
}

export function SuperAdminTab() {
  const [inviteOpen, setInviteOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<Member | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Member | null>(null);

  const membersQ = useQuery({
    queryKey: ["team-members"],
    queryFn: async () => {
      const json = await teamFetch<{ members: Member[] }>("/");
      return json.members ?? [];
    },
  });

  // Sites this admin owns — used by both the invite form and the edit dialog
  // to render checkboxes. Read straight from the sites table because the
  // REST shim already scopes by user_id for non-employees.
  const sitesQ = useQuery({
    queryKey: ["my-sites"],
    queryFn: async () => {
      const { data } = await supabase
        .from("sites")
        .select("id, name")
        .order("name");
      return (data ?? []) as Site[];
    },
  });

  const siteNameById = useMemo(() => {
    const m = new Map<string, string>();
    for (const s of sitesQ.data ?? []) m.set(s.id, s.name);
    return m;
  }, [sitesQ.data]);

  const refresh = () => membersQ.refetch();

  const doDelete = async () => {
    if (!deleteTarget) return;
    try {
      await teamFetch(`/${deleteTarget.id}`, { method: "DELETE" });
      toast({ title: "Funcionário removido", description: `${labelOf(deleteTarget)} perdeu o acesso.` });
      setDeleteTarget(null);
      refresh();
    } catch (e: any) {
      toast({ title: "Erro ao remover", description: e?.message ?? "Falhou", variant: "destructive" });
    }
  };

  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <CardTitle className="flex items-center gap-2">
              <ShieldCheck className="h-5 w-5" /> Super Adm — Pessoas com acesso
            </CardTitle>
            <p className="text-xs text-muted-foreground mt-1">
              Convide funcionários para usar a dashboard e escolha quais sites cada um pode ver.
              Cada pessoa tem login + senha próprios; os dados ficam na sua conta.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={refresh}
              disabled={membersQ.isFetching}
              className="gap-2"
            >
              {membersQ.isFetching
                ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                : <RefreshCw className="h-3.5 w-3.5" />}
              Atualizar
            </Button>
            <Button size="sm" onClick={() => setInviteOpen(true)} className="gap-2">
              <UserPlus className="h-3.5 w-3.5" />
              Adicionar pessoa
            </Button>
          </div>
        </div>
      </CardHeader>

      <CardContent>
        {membersQ.isLoading ? (
          <div className="text-center py-12 text-sm text-muted-foreground">
            <Loader2 className="inline h-4 w-4 animate-spin mr-2" />
            Carregando equipe…
          </div>
        ) : (membersQ.data?.length ?? 0) === 0 ? (
          <div className="text-center py-12">
            <Users className="h-10 w-10 mx-auto text-muted-foreground/40 mb-3" />
            <p className="text-sm text-muted-foreground mb-4">
              Você ainda não convidou ninguém. Adicione pessoas pra dividir o controle dos sites.
            </p>
            <Button size="sm" onClick={() => setInviteOpen(true)} className="gap-2">
              <UserPlus className="h-3.5 w-3.5" /> Adicionar primeira pessoa
            </Button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Pessoa</TableHead>
                  <TableHead>Email</TableHead>
                  <TableHead>Sites com acesso</TableHead>
                  <TableHead className="w-[140px]">Desde</TableHead>
                  <TableHead className="w-[120px] text-right pr-4">Ações</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {membersQ.data!.map((m) => (
                  <TableRow key={m.id}>
                    <TableCell className="font-medium">
                      <div className="flex items-center gap-2">
                        <div className="h-7 w-7 rounded-full bg-primary/10 text-primary flex items-center justify-center text-xs font-semibold">
                          {initialsOf(labelOf(m))}
                        </div>
                        {labelOf(m)}
                      </div>
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      <span className="inline-flex items-center gap-1.5">
                        <Mail className="h-3 w-3" />
                        {m.email}
                      </span>
                    </TableCell>
                    <TableCell>
                      {m.site_ids.length === 0 ? (
                        <span className="text-xs text-muted-foreground">— nenhum site —</span>
                      ) : (
                        <div className="flex flex-wrap gap-1">
                          {m.site_ids.map((sid) => (
                            <Badge key={sid} variant="outline" className="text-[10px] gap-1">
                              <Globe className="h-2.5 w-2.5" />
                              {siteNameById.get(sid) ?? sid.slice(0, 8)}
                            </Badge>
                          ))}
                        </div>
                      )}
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground tabular-nums">
                      {fmtDate(m.created_at)}
                    </TableCell>
                    <TableCell className="text-right pr-4">
                      <div className="flex justify-end gap-1">
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-8 px-2"
                          title="Editar nome e sites"
                          onClick={() => setEditTarget(m)}
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-8 px-2 text-danger hover:text-danger"
                          title="Remover acesso"
                          onClick={() => setDeleteTarget(m)}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>

      {inviteOpen && (
        <InviteDialog
          open={inviteOpen}
          onClose={() => setInviteOpen(false)}
          sites={sitesQ.data ?? []}
          onCreated={() => { setInviteOpen(false); refresh(); }}
        />
      )}

      {editTarget && (
        <EditDialog
          member={editTarget}
          sites={sitesQ.data ?? []}
          onClose={() => setEditTarget(null)}
          onSaved={() => { setEditTarget(null); refresh(); }}
        />
      )}

      <AlertDialog open={!!deleteTarget} onOpenChange={(o) => !o && setDeleteTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remover acesso?</AlertDialogTitle>
            <AlertDialogDescription>
              {deleteTarget && (
                <>
                  <span className="font-medium text-foreground">{labelOf(deleteTarget)}</span>
                  {" "}({deleteTarget.email}) não poderá mais fazer login.
                  Esta ação não pode ser desfeita.
                </>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              onClick={doDelete}
              className="bg-danger text-danger-foreground hover:bg-danger/90"
            >
              Remover
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}

// ───────────────────────────────────────────────────────────────────────────
//  Invite dialog: create a new employee user
// ───────────────────────────────────────────────────────────────────────────
function InviteDialog({
  open, onClose, sites, onCreated,
}: { open: boolean; onClose: () => void; sites: Site[]; onCreated: () => void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [siteIds, setSiteIds] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);

  const toggle = (id: string) => {
    setSiteIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const submit = async () => {
    if (!email.includes("@")) {
      toast({ title: "Email inválido", variant: "destructive" });
      return;
    }
    if (password.length < 6) {
      toast({ title: "Senha curta", description: "Mínimo 6 caracteres.", variant: "destructive" });
      return;
    }
    if (siteIds.size === 0) {
      toast({ title: "Escolha pelo menos 1 site", variant: "destructive" });
      return;
    }
    setBusy(true);
    try {
      await teamFetch("/", {
        method: "POST",
        body: JSON.stringify({
          email: email.trim(),
          password,
          display_name: displayName.trim() || null,
          site_ids: [...siteIds],
        }),
      });
      toast({
        title: "Pessoa adicionada",
        description: `${displayName || email} agora pode fazer login.`,
      });
      onCreated();
    } catch (e: any) {
      toast({ title: "Erro ao adicionar", description: e?.message ?? "Falhou", variant: "destructive" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <UserPlus className="h-4 w-4" /> Adicionar pessoa à equipe
          </DialogTitle>
          <DialogDescription className="text-xs">
            A pessoa vai usar email + senha pra entrar. Escolha quais sites ela poderá ver.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 py-2">
          <div className="space-y-1.5">
            <Label htmlFor="invite-name" className="text-xs">Nome (opcional)</Label>
            <Input
              id="invite-name"
              placeholder="Ex.: João Operador"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              autoFocus
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="invite-email" className="text-xs">Email *</Label>
            <Input
              id="invite-email"
              type="email"
              placeholder="joao@empresa.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="invite-pass" className="text-xs">Senha provisória *</Label>
            <Input
              id="invite-pass"
              type="password"
              placeholder="Mínimo 6 caracteres"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
            <p className="text-[10px] text-muted-foreground">
              Compartilhe essa senha com ela; pode ser trocada depois nas configurações.
            </p>
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs">Sites que ela poderá ver *</Label>
            <SitesPicker sites={sites} selected={siteIds} onToggle={toggle} />
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>Cancelar</Button>
          <Button onClick={submit} disabled={busy} className="gap-2">
            {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            Adicionar
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ───────────────────────────────────────────────────────────────────────────
//  Edit dialog: update name + site permissions for an existing employee
// ───────────────────────────────────────────────────────────────────────────
function EditDialog({
  member, sites, onClose, onSaved,
}: { member: Member; sites: Site[]; onClose: () => void; onSaved: () => void }) {
  const [displayName, setDisplayName] = useState(member.display_name ?? "");
  const [siteIds, setSiteIds] = useState<Set<string>>(new Set(member.site_ids));
  const [busy, setBusy] = useState(false);

  // Reset state whenever a different member is opened.
  useEffect(() => {
    setDisplayName(member.display_name ?? "");
    setSiteIds(new Set(member.site_ids));
  }, [member.id, member.display_name, member.site_ids]);

  const toggle = (id: string) => {
    setSiteIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const submit = async () => {
    if (siteIds.size === 0) {
      toast({ title: "Escolha pelo menos 1 site", variant: "destructive" });
      return;
    }
    setBusy(true);
    try {
      await teamFetch(`/${member.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          display_name: displayName.trim() || null,
          site_ids: [...siteIds],
        }),
      });
      toast({ title: "Atualizado", description: `Alterações salvas para ${labelOf(member)}.` });
      onSaved();
    } catch (e: any) {
      toast({ title: "Erro ao salvar", description: e?.message ?? "Falhou", variant: "destructive" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={true} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Pencil className="h-4 w-4" /> Editar acesso
          </DialogTitle>
          <DialogDescription className="text-xs">
            Mude o nome ou os sites de <span className="font-medium text-foreground">{member.email}</span>.
            O email/senha de login não muda aqui.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 py-2">
          <div className="space-y-1.5">
            <Label htmlFor="edit-name" className="text-xs">Nome</Label>
            <Input
              id="edit-name"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              autoFocus
            />
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs">Sites que ela pode ver</Label>
            <SitesPicker sites={sites} selected={siteIds} onToggle={toggle} />
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>Cancelar</Button>
          <Button onClick={submit} disabled={busy} className="gap-2">
            {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            Salvar
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ───────────────────────────────────────────────────────────────────────────
//  Sites multi-picker (shared between invite and edit dialogs)
// ───────────────────────────────────────────────────────────────────────────
function SitesPicker({
  sites, selected, onToggle,
}: { sites: Site[]; selected: Set<string>; onToggle: (id: string) => void }) {
  if (sites.length === 0) {
    return (
      <div className="text-xs text-muted-foreground border border-dashed rounded p-3">
        Você ainda não tem nenhum site cadastrado. Adicione um na aba <b>Placements</b> antes de
        convidar pessoas.
      </div>
    );
  }
  return (
    <div className="max-h-[200px] overflow-y-auto border rounded">
      {sites.map((s, i) => (
        <label
          key={s.id}
          className={
            "flex items-center gap-2 px-3 py-1.5 text-xs cursor-pointer hover:bg-accent " +
            (i > 0 ? "border-t" : "")
          }
        >
          <Checkbox
            checked={selected.has(s.id)}
            onCheckedChange={() => onToggle(s.id)}
          />
          <Globe className="h-3 w-3 text-muted-foreground" />
          {s.name}
        </label>
      ))}
    </div>
  );
}

// ───────────────────────────────────────────────────────────────────────────
//  Helpers
// ───────────────────────────────────────────────────────────────────────────
function labelOf(m: Member): string {
  return m.display_name?.trim() || m.email.split("@")[0];
}

function initialsOf(name: string): string {
  const parts = name.split(/[\s.@]+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function fmtDate(iso: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit", year: "numeric" });
}
