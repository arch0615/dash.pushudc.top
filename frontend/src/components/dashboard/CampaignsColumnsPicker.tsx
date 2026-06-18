// Column visibility picker for the Campanhas table. Renders a dropdown of
// checkboxes — one per toggleable column — with state persisted to
// localStorage so the choice survives reloads. The Campanhas table has
// ~14 metric columns and most users only care about a few at a time;
// this lets them collapse the rest without losing the data.
//
// Two columns (Nome and Ações) are always shown and not exposed here:
// without them the table has no anchor and no controls.

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Columns3, Check } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  DropdownMenuCheckboxItem,
} from "@/components/ui/dropdown-menu";

export const CAMPAIGN_COLUMNS = [
  { key: "campaign_id", label: "Campaign ID", defaultVisible: true },
  { key: "final_url",   label: "Final URL",   defaultVisible: true },
  { key: "spend",       label: "Gasto",       defaultVisible: true },
  { key: "revenue",     label: "Receita",     defaultVisible: true },
  { key: "profit",      label: "Lucro",       defaultVisible: true },
  { key: "roi",         label: "ROI",         defaultVisible: true },
  { key: "roas",        label: "ROAS",        defaultVisible: false },
  { key: "ecpm",        label: "eCPM",        defaultVisible: true },
  { key: "impressions", label: "Impressões",  defaultVisible: false },
  { key: "clicks",      label: "Cliques",     defaultVisible: false },
  { key: "ctr",         label: "CTR",         defaultVisible: true },
  { key: "conversions", label: "Conv.",       defaultVisible: true },
  { key: "convRate",    label: "Tx. Conv.",   defaultVisible: false },
  { key: "cpa",         label: "CPA",         defaultVisible: true },
] as const;

export type CampaignColumnKey = (typeof CAMPAIGN_COLUMNS)[number]["key"];

const STORAGE_KEY = "dashboard:campaigns-cols";

export function loadStoredColumns(): Set<CampaignColumnKey> {
  // Read in a `useState` initializer so SSR or first paint sees the right set.
  // Falls back to defaults if no storage entry or if storage is unreadable
  // (Safari private mode etc.).
  if (typeof window === "undefined") {
    return new Set(CAMPAIGN_COLUMNS.filter((c) => c.defaultVisible).map((c) => c.key));
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) {
        const valid = new Set(CAMPAIGN_COLUMNS.map((c) => c.key));
        return new Set(arr.filter((k: string) => valid.has(k as CampaignColumnKey)) as CampaignColumnKey[]);
      }
    }
  } catch {
    // ignore
  }
  return new Set(CAMPAIGN_COLUMNS.filter((c) => c.defaultVisible).map((c) => c.key));
}

interface Props {
  visible: Set<CampaignColumnKey>;
  onChange: (next: Set<CampaignColumnKey>) => void;
}

export function CampaignsColumnsPicker({ visible, onChange }: Props) {
  // Persist whenever visibility changes. Doing it here (not in the parent)
  // keeps the parent's render tree dumb — it just passes visible down.
  useEffect(() => {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify([...visible]));
    } catch {
      // ignore
    }
  }, [visible]);

  const toggle = (key: CampaignColumnKey) => {
    const next = new Set(visible);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    onChange(next);
  };

  const showAll = () => onChange(new Set(CAMPAIGN_COLUMNS.map((c) => c.key)));
  const resetDefaults = () =>
    onChange(new Set(CAMPAIGN_COLUMNS.filter((c) => c.defaultVisible).map((c) => c.key)));

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" className="h-8 gap-2 text-xs">
          <Columns3 className="h-3.5 w-3.5" />
          Colunas ({visible.size})
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuLabel className="text-xs">Mostrar colunas</DropdownMenuLabel>
        <DropdownMenuSeparator />
        {CAMPAIGN_COLUMNS.map((c) => (
          <DropdownMenuCheckboxItem
            key={c.key}
            checked={visible.has(c.key)}
            onSelect={(e) => e.preventDefault()}
            onCheckedChange={() => toggle(c.key)}
            className="text-xs"
          >
            {c.label}
          </DropdownMenuCheckboxItem>
        ))}
        <DropdownMenuSeparator />
        <button
          className="w-full text-left text-xs px-2 py-1.5 hover:bg-accent rounded flex items-center gap-2"
          onClick={showAll}
        >
          <Check className="h-3.5 w-3.5" />
          Mostrar todas
        </button>
        <button
          className="w-full text-left text-xs px-2 py-1.5 hover:bg-accent rounded text-muted-foreground"
          onClick={resetDefaults}
        >
          Restaurar padrão
        </button>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
