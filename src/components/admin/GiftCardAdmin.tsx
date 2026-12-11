import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, ChevronLeft, ChevronRight, Gift, Loader2, Mail, RefreshCcw, Search } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { supabase } from "@/integrations/supabase/client";
import { useToast } from "@/hooks/use-toast";
import { formatGiftCardCode, printedExpiryDate, readFunctionError } from "@/lib/giftCard";
import type { GiftCardRow } from "@/lib/giftCard";

// Staff panel for gift cards (Ronneby only). All data goes through the
// admin-gift-cards edge function; the admin copy is Swedish and hardcoded like
// the rest of the admin page.

type Filter = "active" | "expired" | "empty" | "all";

interface LedgerRow {
  id: string;
  kind: "redeem" | "refund" | "adjust";
  amount: number;
  created_at: string;
  note: string | null;
  booking: { booking_date: string; time_slot: string } | null;
}

interface GiftCardErrorRow {
  id: string;
  created_at: string;
  context: string;
  error: string;
  booking_id: string | null;
}

interface ListResponse {
  cards: GiftCardRow[];
  total: number;
  page: number;
  pageSize?: number;
}

interface DetailResponse {
  card: GiftCardRow;
  transactions: LedgerRow[];
}

const FILTER_LABELS: Record<Filter, string> = {
  active: "Aktiva",
  expired: "Utgångna",
  empty: "Tomma",
  all: "Alla",
};

const KIND_LABELS: Record<LedgerRow["kind"] | "purchase", string> = {
  purchase: "Köp",
  redeem: "Inlöst",
  refund: "Återförd",
  adjust: "Manuell ändring",
};

const DEFAULT_PAGE_SIZE = 25;
const MAX_ADJUST_AMOUNT = 100000;
const MAX_NOTE_LENGTH = 500;
const TIME_ZONE = "Europe/Stockholm";

async function callAdmin<T>(adminCode: string, action: string, body: Record<string, unknown> = {}): Promise<T> {
  const { data, error } = await supabase.functions.invoke("admin-gift-cards", {
    body: { adminAccessCode: adminCode, action, ...body },
  });
  if (error) {
    const info = await readFunctionError(error);
    throw new Error(info.error ?? error.message);
  }
  if (data?.error) throw new Error(data.error);
  return data as T;
}

const errorText = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback);

const formatDate = (iso: string) => new Date(iso).toLocaleDateString("sv-SE", { timeZone: TIME_ZONE });

const formatDateTime = (iso: string) =>
  new Date(iso).toLocaleString("sv-SE", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });

const kr = (n: number) => `${n.toLocaleString("sv-SE")} kr`;

const signedKr = (n: number) => (n < 0 ? `−${kr(Math.abs(n))}` : `+${kr(n)}`);

function cardStatus(card: GiftCardRow): { label: string; variant: "default" | "secondary" | "destructive" | "outline" } {
  if (card.status === "void") return { label: "Annullerat", variant: "destructive" };
  if (card.status === "pending") return { label: "Väntar", variant: "outline" };
  if (card.expires_at && new Date(card.expires_at).getTime() <= Date.now()) return { label: "Utgånget", variant: "outline" };
  if (card.balance === 0) return { label: "Tomt", variant: "secondary" };
  return { label: "Aktivt", variant: "default" };
}

/* ----------------------------- detail dialog ----------------------------- */

interface DetailProps {
  adminCode: string;
  cardId: string;
  onChanged: () => void;
}

const GiftCardDetail = ({ adminCode, cardId, onChanged }: DetailProps) => {
  const { toast } = useToast();
  const [detail, setDetail] = useState<DetailResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [mode, setMode] = useState<"deduct" | "add">("deduct");
  const [amountInput, setAmountInput] = useState("");
  const [note, setNote] = useState("");
  const [adjusting, setAdjusting] = useState(false);
  const [adjustError, setAdjustError] = useState<string | null>(null);
  const [resending, setResending] = useState(false);
  // State updates are async; the refs close the gap between two quick clicks.
  const adjustingRef = useRef(false);
  const resendingRef = useRef(false);

  const load = useCallback(async () => {
    try {
      const res = await callAdmin<DetailResponse>(adminCode, "get", { id: cardId });
      setDetail(res);
      setLoadError(null);
    } catch (e) {
      setLoadError(errorText(e, "Kunde inte hämta presentkortet"));
    } finally {
      setLoading(false);
    }
  }, [adminCode, cardId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-10 text-muted-foreground">
        <Loader2 className="mr-2 h-5 w-5 animate-spin" /> Laddar...
      </div>
    );
  }
  if (!detail) {
    return <p className="py-6 text-center text-sm text-destructive">{loadError ?? "Presentkortet hittades inte"}</p>;
  }

  const { card, transactions } = detail;
  const status = cardStatus(card);
  const isActive = card.status === "active";

  const trimmedAmount = amountInput.trim();
  const amountNum = /^\d+$/.test(trimmedAmount) ? parseInt(trimmedAmount, 10) : NaN;
  const amountValid = Number.isInteger(amountNum) && amountNum > 0 && amountNum <= MAX_ADJUST_AMOUNT;
  const signedAmount = amountValid ? (mode === "deduct" ? -amountNum : amountNum) : 0;
  const newBalance = card.balance + signedAmount;
  const wouldGoNegative = amountValid && newBalance < 0;
  const noteValid = note.trim() !== "";
  const canSubmit = isActive && amountValid && noteValid && !wouldGoNegative && !adjusting;

  const handleAdjust = async () => {
    if (adjustingRef.current || !canSubmit) return;
    adjustingRef.current = true;
    setAdjusting(true);
    setAdjustError(null);
    try {
      const res = await callAdmin<{ balance: number }>(adminCode, "adjust", {
        id: cardId,
        amount: signedAmount,
        note: note.trim(),
      });
      toast({ title: "Saldot ändrat", description: `Nytt saldo: ${kr(res.balance)}` });
      setAmountInput("");
      setNote("");
      await load();
      onChanged();
    } catch (e) {
      setAdjustError(errorText(e, "Kunde inte ändra saldot"));
      // The request may have gone through before the failure: show the real ledger.
      await load();
      onChanged();
    } finally {
      adjustingRef.current = false;
      setAdjusting(false);
    }
  };

  const handleResend = async () => {
    if (resendingRef.current) return;
    if (!window.confirm(`Skicka presentkortet till ${card.buyer_email} igen?`)) return;
    resendingRef.current = true;
    setResending(true);
    try {
      const res = await callAdmin<{ outcome: "sent" | "skipped" | "failed" }>(adminCode, "resend", { id: cardId });
      if (res.outcome === "sent") {
        toast({ title: "Mejlet skickades", description: card.buyer_email });
      } else if (res.outcome === "skipped") {
        toast({
          title: "Mejlet skickades inte",
          description: "Ett utskick pågår redan. Vänta en stund och försök igen.",
          variant: "destructive",
        });
      } else {
        toast({ title: "Det gick inte att skicka mejlet", description: "Försök igen om en stund.", variant: "destructive" });
      }
      await load();
    } catch (e) {
      toast({ title: "Det gick inte att skicka mejlet", description: errorText(e, "Okänt fel"), variant: "destructive" });
    } finally {
      resendingRef.current = false;
      setResending(false);
    }
  };

  const fields: { label: string; value: string }[] = [
    { label: "Köpare", value: card.buyer_email },
    { label: "Till", value: card.recipient_name || "–" },
    { label: "Från", value: card.sender_name || "–" },
    { label: "Köpt", value: card.activated_at ? formatDateTime(card.activated_at) : formatDateTime(card.created_at) },
    { label: "Giltigt till", value: card.expires_at ? printedExpiryDate(card.expires_at) : "–" },
    { label: "Språk", value: card.language === "sv" ? "Svenska" : "Engelska" },
    {
      label: "Mejl skickat",
      value: card.email_sent_at ? formatDateTime(card.email_sent_at) : "Inte skickat",
    },
  ];

  const ledger: { key: string; label: string; date: string; amount: number; booking: string; note: string }[] = [
    {
      key: "purchase",
      label: KIND_LABELS.purchase,
      date: card.activated_at ?? card.created_at,
      amount: card.initial_amount,
      booking: "–",
      note: "",
    },
    ...transactions.map((t) => ({
      key: t.id,
      label: KIND_LABELS[t.kind] ?? t.kind,
      date: t.created_at,
      amount: t.amount,
      booking: t.booking ? `${t.booking.booking_date} ${t.booking.time_slot.slice(0, 5)}` : "–",
      note: t.note ?? "",
    })),
  ];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-3">
        <span data-cs-mask className="font-mono text-lg font-semibold">{card.code ? formatGiftCardCode(card.code) : "–"}</span>
        <Badge variant={status.variant}>{status.label}</Badge>
        <span className="ml-auto text-sm">
          Saldo <strong>{kr(card.balance)}</strong>
          <span className="text-muted-foreground"> av {kr(card.initial_amount)}</span>
        </span>
      </div>

      <dl className="grid grid-cols-1 gap-x-6 gap-y-2 rounded-lg border p-4 text-sm sm:grid-cols-2">
        {fields.map((f) => (
          <div key={f.label} className="flex justify-between gap-3 sm:block">
            <dt className="text-xs text-muted-foreground">{f.label}</dt>
            <dd className="break-words text-right sm:text-left">{f.value}</dd>
          </div>
        ))}
        <div className="sm:col-span-2">
          <dt className="text-xs text-muted-foreground">Hälsning</dt>
          <dd className="whitespace-pre-wrap break-words">{card.message || "–"}</dd>
        </div>
      </dl>

      <div>
        <h3 className="mb-2 text-sm font-medium">Historik</h3>
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b bg-muted/40 text-left text-xs text-muted-foreground">
                <th className="px-3 py-2 font-medium">Datum</th>
                <th className="px-3 py-2 font-medium">Typ</th>
                <th className="px-3 py-2 text-right font-medium">Belopp</th>
                <th className="px-3 py-2 font-medium">Bokning</th>
                <th className="px-3 py-2 font-medium">Anteckning</th>
              </tr>
            </thead>
            <tbody>
              {ledger.map((row) => (
                <tr key={row.key} className="border-b last:border-b-0 align-top">
                  <td className="whitespace-nowrap px-3 py-2">{formatDateTime(row.date)}</td>
                  <td className="whitespace-nowrap px-3 py-2">{row.label}</td>
                  <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums">{signedKr(row.amount)}</td>
                  <td className="whitespace-nowrap px-3 py-2">{row.booking}</td>
                  <td className="break-words px-3 py-2 text-muted-foreground">{row.note || "–"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {isActive ? (
        <div className="space-y-3 rounded-lg border p-4">
          <h3 className="text-sm font-medium">Ändra saldo</h3>
          <div className="flex flex-wrap items-end gap-3">
            <div className="flex gap-2" role="group" aria-label="Typ av ändring">
              <Button
                type="button"
                size="sm"
                variant={mode === "deduct" ? "default" : "outline"}
                aria-pressed={mode === "deduct"}
                disabled={adjusting}
                onClick={() => setMode("deduct")}
              >
                Dra av
              </Button>
              <Button
                type="button"
                size="sm"
                variant={mode === "add" ? "default" : "outline"}
                aria-pressed={mode === "add"}
                disabled={adjusting}
                onClick={() => setMode("add")}
              >
                Lägg till
              </Button>
            </div>
            <div className="w-32 space-y-1">
              <Label htmlFor="gc-adjust-amount" className="text-xs">
                Belopp (kr)
              </Label>
              <Input
                id="gc-adjust-amount"
                inputMode="numeric"
                autoComplete="off"
                placeholder="0"
                value={amountInput}
                disabled={adjusting}
                onChange={(e) => setAmountInput(e.target.value)}
              />
            </div>
          </div>

          <div className="space-y-1">
            <Label htmlFor="gc-adjust-note" className="text-xs">
              Anteckning (obligatorisk)
            </Label>
            <Textarea
              id="gc-adjust-note"
              rows={2}
              maxLength={MAX_NOTE_LENGTH}
              placeholder="T.ex. Telefonbokning 2027-01-12 14:00, 8 pers"
              value={note}
              disabled={adjusting}
              onChange={(e) => setNote(e.target.value)}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className={`text-sm ${wouldGoNegative ? "text-destructive" : ""}`}>
              Nytt saldo: <strong>{amountValid ? kr(newBalance) : "–"}</strong>
              {wouldGoNegative && " (saldot kan inte bli negativt)"}
            </p>
            <Button type="button" onClick={handleAdjust} disabled={!canSubmit}>
              {adjusting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Bekräfta ändring
            </Button>
          </div>
          {adjustError && <p className="text-sm text-destructive">{adjustError}</p>}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">Saldot kan inte ändras på ett presentkort som inte är aktivt.</p>
      )}

      {isActive && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-4">
          <p className="text-sm text-muted-foreground">Skickar presentkortet och PDF:en till {card.buyer_email}.</p>
          <Button type="button" variant="outline" onClick={handleResend} disabled={resending}>
            {resending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Mail className="mr-2 h-4 w-4" />}
            Skicka mejlet igen
          </Button>
        </div>
      )}
    </div>
  );
};

/* -------------------------------- panel -------------------------------- */

interface GiftCardAdminProps {
  adminCode: string;
}

const GiftCardAdmin = ({ adminCode }: GiftCardAdminProps) => {
  const [searchInput, setSearchInput] = useState("");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("active");
  const [page, setPage] = useState(0);
  const [cards, setCards] = useState<GiftCardRow[]>([]);
  const [total, setTotal] = useState(0);
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE);
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [errorRows, setErrorRows] = useState<GiftCardErrorRow[]>([]);
  const [errorsFailed, setErrorsFailed] = useState(false);
  const requestRef = useRef(0);

  // Debounce the search box: 300 ms after the last keystroke, back to page 1.
  useEffect(() => {
    const timer = setTimeout(() => {
      setQuery(searchInput.trim());
      setPage(0);
    }, 300);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const loadCards = useCallback(async () => {
    const requestId = ++requestRef.current;
    setLoading(true);
    setListError(null);
    try {
      const res = await callAdmin<ListResponse>(adminCode, "list", { query, filter, page });
      if (requestId !== requestRef.current) return; // a newer request superseded this one
      setCards(res.cards);
      setTotal(res.total);
      setPageSize(res.pageSize || DEFAULT_PAGE_SIZE);
      if (res.page !== page) setPage(res.page); // the server clamped a page that no longer exists
    } catch (e) {
      if (requestId !== requestRef.current) return;
      setListError(errorText(e, "Kunde inte hämta presentkorten"));
    } finally {
      if (requestId === requestRef.current) setLoading(false);
    }
  }, [adminCode, query, filter, page]);

  useEffect(() => {
    void loadCards();
  }, [loadCards]);

  const loadErrors = useCallback(async () => {
    try {
      const res = await callAdmin<{ errors: GiftCardErrorRow[] }>(adminCode, "errors");
      setErrorRows(res.errors ?? []);
      setErrorsFailed(false);
    } catch {
      setErrorsFailed(true);
    }
  }, [adminCode]);

  useEffect(() => {
    void loadErrors();
  }, [loadErrors]);

  const refresh = () => {
    void loadCards();
    void loadErrors();
  };

  const lastPage = Math.max(0, Math.ceil(total / pageSize) - 1);
  const firstShown = total === 0 ? 0 : page * pageSize + 1;
  const lastShown = Math.min(total, page * pageSize + cards.length);

  return (
    <>
      <Card>
        <CardHeader className="flex flex-row items-center justify-between space-y-0 border-b pb-3">
          <div className="flex items-center gap-2">
            <Gift className="h-5 w-5 text-primary" />
            <CardTitle className="text-base">Presentkort</CardTitle>
            {total > 0 && <Badge variant="secondary">{total}</Badge>}
          </div>
          <Button variant="outline" size="icon" className="h-8 w-8" onClick={refresh} disabled={loading} aria-label="Uppdatera">
            {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCcw className="h-4 w-4" />}
          </Button>
        </CardHeader>
        <CardContent className="space-y-4 p-4">
          {errorRows.length > 0 && (
            <div className="rounded-lg border border-destructive/40 bg-destructive/5 p-3">
              <div className="flex items-center gap-2 text-sm font-medium text-destructive">
                <AlertTriangle className="h-4 w-4" />
                Fel
                <Badge variant="destructive">{errorRows.length}</Badge>
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                Senaste felen från presentkortens automatiska återföring. Kontrollera berörda bokningar och korrigera saldot vid behov.
              </p>
              <ul className="mt-2 max-h-48 space-y-2 overflow-y-auto text-xs">
                {errorRows.map((row) => (
                  <li key={row.id} className="rounded border bg-background p-2">
                    <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-muted-foreground">
                      <span>{formatDateTime(row.created_at)}</span>
                      <span className="font-medium text-foreground">{row.context}</span>
                      {row.booking_id && <span className="break-all font-mono">{row.booking_id}</span>}
                    </div>
                    <p className="mt-0.5 break-words">{row.error}</p>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {errorsFailed && <p className="text-xs text-muted-foreground">Kunde inte läsa felloggen.</p>}

          <div className="flex flex-col gap-3 sm:flex-row">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={searchInput}
                data-cs-mask
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="Sök kod, e-post eller namn"
                aria-label="Sök presentkort"
                className="pl-9"
              />
            </div>
            <Select
              value={filter}
              onValueChange={(value) => {
                setFilter(value as Filter);
                setPage(0);
              }}
            >
              <SelectTrigger className="sm:w-40" aria-label="Filter">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(Object.keys(FILTER_LABELS) as Filter[]).map((f) => (
                  <SelectItem key={f} value={f}>
                    {FILTER_LABELS[f]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {listError && <p className="text-sm text-destructive">{listError}</p>}

          {loading && cards.length === 0 ? (
            <div className="flex items-center justify-center py-8 text-muted-foreground">
              <Loader2 className="mr-2 h-5 w-5 animate-spin" /> Laddar presentkort...
            </div>
          ) : cards.length === 0 ? (
            !listError && <p className="py-8 text-center text-muted-foreground">Inga presentkort hittades</p>
          ) : (
            <div className={`overflow-x-auto rounded-lg border ${loading ? "opacity-60" : ""}`}>
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b bg-muted/40 text-left text-xs text-muted-foreground">
                    <th className="px-3 py-2 font-medium">Kod</th>
                    <th className="px-3 py-2 font-medium">Saldo</th>
                    <th className="px-3 py-2 font-medium">Köpare</th>
                    <th className="px-3 py-2 font-medium">Till / Från</th>
                    <th className="px-3 py-2 font-medium">Köpt</th>
                    <th className="px-3 py-2 font-medium">Giltigt till</th>
                    <th className="px-3 py-2 font-medium">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {cards.map((card) => {
                    const status = cardStatus(card);
                    return (
                      <tr
                        key={card.id}
                        onClick={() => setSelectedId(card.id)}
                        className="cursor-pointer border-b align-top last:border-b-0 hover:bg-muted/50"
                      >
                        <td className="whitespace-nowrap px-3 py-2">
                          <button type="button" data-cs-mask className="font-mono underline-offset-2 hover:underline focus-visible:underline">
                            {card.code ? formatGiftCardCode(card.code) : "–"}
                          </button>
                        </td>
                        <td className="whitespace-nowrap px-3 py-2 tabular-nums">
                          {kr(card.balance)}
                          <span className="text-muted-foreground"> / {kr(card.initial_amount)}</span>
                        </td>
                        <td className="break-all px-3 py-2">{card.buyer_email}</td>
                        <td className="px-3 py-2 text-xs">
                          <div>Till: {card.recipient_name || "–"}</div>
                          <div className="text-muted-foreground">Från: {card.sender_name || "–"}</div>
                        </td>
                        <td className="whitespace-nowrap px-3 py-2">
                          {formatDate(card.activated_at ?? card.created_at)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2">
                          {card.expires_at ? printedExpiryDate(card.expires_at) : "–"}
                        </td>
                        <td className="px-3 py-2">
                          <Badge variant={status.variant}>{status.label}</Badge>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {total > 0 && (
            <div className="flex items-center justify-between gap-3">
              <p className="text-xs text-muted-foreground">
                Visar {firstShown}–{lastShown} av {total}
              </p>
              <div className="flex gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setPage((p) => Math.max(0, p - 1))}
                  disabled={loading || page <= 0}
                >
                  <ChevronLeft className="mr-1 h-4 w-4" />
                  Föregående
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setPage((p) => Math.min(lastPage, p + 1))}
                  disabled={loading || page >= lastPage}
                >
                  Nästa
                  <ChevronRight className="ml-1 h-4 w-4" />
                </Button>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      <Dialog
        open={selectedId !== null}
        onOpenChange={(open) => {
          if (!open) setSelectedId(null);
        }}
      >
        <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Presentkort</DialogTitle>
            <DialogDescription>Uppgifter, historik och manuell ändring av saldot.</DialogDescription>
          </DialogHeader>
          {selectedId && (
            <GiftCardDetail key={selectedId} adminCode={adminCode} cardId={selectedId} onChanged={() => void loadCards()} />
          )}
        </DialogContent>
      </Dialog>
    </>
  );
};

export default GiftCardAdmin;
