import { useEffect, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { CheckCircle2, Clock, Copy, Gift, Loader2, SearchX, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Footer } from "@/components/landing/Footer";
import { GiftCardPreview } from "@/components/giftcard/GiftCardPreview";
import { useSiteLocation } from "@/contexts/LocationContext";
import { useToast } from "@/hooks/use-toast";
import { supabase } from "@/integrations/supabase/client";
import { formatGiftCardCode } from "@/lib/giftCard";

// The card is activated by the Stripe webhook or by this very call, so the
// first answer is usually "active". If it is not, ask again a few times.
const POLL_INTERVAL_MS = 2000;
const MAX_POLLS = 10;

interface ActiveCard {
  amount: number;
  code: string;
  expiresAt: string;
  buyerEmail: string;
}

type View =
  | { kind: "loading" }
  | { kind: "active"; card: ActiveCard }
  | { kind: "processing" }
  | { kind: "void" }
  | { kind: "notFound" };

// supabase-js reports a non-2xx answer as an error whose `context` is the
// fetch Response.
const httpStatus = (error: unknown): number | undefined =>
  (error as { context?: { status?: number } } | null)?.context?.status;

function toActiveCard(data: unknown): ActiveCard | null {
  if (!data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  if (d.status !== "active") return null;
  if (typeof d.amount !== "number" || typeof d.code !== "string" || typeof d.expiresAt !== "string") return null;
  return {
    amount: d.amount,
    code: d.code,
    expiresAt: d.expiresAt,
    buyerEmail: typeof d.buyerEmail === "string" ? d.buyerEmail : "",
  };
}

const GiftCardThanks = () => {
  const { t } = useTranslation();
  const { to: lp } = useSiteLocation();
  const { toast } = useToast();
  const [searchParams] = useSearchParams();
  const sessionId = searchParams.get("session_id");
  const [view, setView] = useState<View>({ kind: "loading" });

  useEffect(() => {
    if (!sessionId) {
      setView({ kind: "notFound" });
      return;
    }

    setView({ kind: "loading" });
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const check = async (poll: number) => {
      try {
        const { data, error } = await supabase.functions.invoke("verify-giftcard-payment", {
          body: { sessionId },
        });
        if (cancelled) return;
        if (error) {
          if (httpStatus(error) === 404) {
            setView({ kind: "notFound" });
            return;
          }
          // Any other failure (network, 5xx) is treated like "not ready yet".
        } else {
          // Purchase refunded or disputed: the card is not valid. Stop polling.
          if ((data as { status?: unknown } | null)?.status === "void") {
            setView({ kind: "void" });
            return;
          }
          const card = toActiveCard(data);
          if (card) {
            setView({ kind: "active", card });
            return;
          }
        }
      } catch {
        if (cancelled) return;
      }

      if (poll >= MAX_POLLS) {
        setView({ kind: "processing" });
        return;
      }
      timer = setTimeout(() => void check(poll + 1), POLL_INTERVAL_MS);
    };

    void check(0);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [sessionId]);

  const copyCode = async (code: string) => {
    try {
      await navigator.clipboard.writeText(formatGiftCardCode(code));
      toast({ title: t("giftCard.thanks.copied") });
    } catch {
      toast({ title: t("giftCard.thanks.copyFailed"), variant: "destructive" });
    }
  };

  const message = (icon: ReactNode, title: string, body: string, actions: ReactNode, alert = false) => (
    <div
      role={alert ? "alert" : "status"}
      className="mx-auto max-w-lg rounded-2xl border border-border bg-card/60 p-8 text-center"
    >
      <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-primary/10 text-primary">{icon}</div>
      <h1 className="mt-5 font-display text-2xl font-bold tracking-tight sm:text-3xl">{title}</h1>
      <p className="mt-3 leading-relaxed text-muted-foreground">{body}</p>
      <div className="mt-6 flex flex-col items-center justify-center gap-3 sm:flex-row">{actions}</div>
    </div>
  );

  let content: ReactNode;
  if (view.kind === "loading") {
    content = (
      <div role="status" className="flex flex-col items-center gap-4 py-16 text-center text-muted-foreground">
        <Loader2 className="h-8 w-8 animate-spin text-primary motion-reduce:animate-none" aria-hidden="true" />
        <p>{t("giftCard.thanks.loading")}</p>
      </div>
    );
  } else if (view.kind === "processing") {
    content = message(
      <Clock className="h-7 w-7" aria-hidden="true" />,
      t("giftCard.thanks.processingTitle"),
      t("giftCard.thanks.processing"),
      <Button asChild size="lg" variant="outline" className="h-12 rounded-full px-7 font-semibold">
        <Link to={lp("/")}>{t("giftCard.thanks.home")}</Link>
      </Button>
    );
  } else if (view.kind === "void") {
    content = message(
      <XCircle className="h-7 w-7" aria-hidden="true" />,
      t("giftCard.thanks.voidTitle"),
      t("giftCard.thanks.void"),
      <Button asChild size="lg" variant="outline" className="h-12 rounded-full px-7 font-semibold">
        <Link to={lp("/")}>{t("giftCard.thanks.home")}</Link>
      </Button>,
      true
    );
  } else if (view.kind === "notFound") {
    content = message(
      <SearchX className="h-7 w-7" aria-hidden="true" />,
      t("giftCard.thanks.notFoundTitle"),
      t("giftCard.thanks.notFound"),
      <Button asChild size="lg" className="h-12 rounded-full px-7 font-semibold">
        <Link to={lp("/presentkort")}>
          <Gift className="h-5 w-5" aria-hidden="true" />
          {t("giftCard.thanks.backToGiftCards")}
        </Link>
      </Button>,
      true
    );
  } else {
    const { card } = view;
    content = (
      <div className="mx-auto max-w-md text-center">
        <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-primary/10 text-primary">
          <CheckCircle2 className="h-7 w-7" aria-hidden="true" />
        </div>
        <h1 className="mt-5 font-display text-3xl font-bold tracking-tight sm:text-4xl">{t("giftCard.thanks.title")}</h1>
        <p className="mt-2 text-lg text-muted-foreground">{t("giftCard.thanks.subtitle")}</p>

        <GiftCardPreview
          amount={card.amount}
          code={card.code}
          expiresAt={card.expiresAt}
          showPersonal={false}
          className="mt-8 text-left"
        />

        <Button
          type="button"
          variant="outline"
          size="lg"
          onClick={() => void copyCode(card.code)}
          className="mt-5 h-12 w-full rounded-full border-border bg-transparent text-base font-semibold hover:bg-accent"
        >
          <Copy className="h-4 w-4" aria-hidden="true" />
          {t("giftCard.thanks.copy")}
        </Button>

        {card.buyerEmail && (
          <p className="mt-5 break-words text-sm text-muted-foreground">{t("giftCard.thanks.sentTo", { email: card.buyerEmail })}</p>
        )}
        <p className="mt-1 text-sm text-muted-foreground">{t("giftCard.thanks.howTo")}</p>

        <Button
          asChild
          size="lg"
          className="mt-8 h-12 w-full rounded-full text-base font-semibold shadow-[0_0_40px_-10px_hsl(var(--primary)/0.8)] hover:bg-primary hover:brightness-110"
        >
          <Link to={`${lp("/")}?action=book`}>{t("giftCard.thanks.bookNow")}</Link>
        </Button>
      </div>
    );
  }

  return (
    <div className="theme-venue min-h-screen bg-background pt-24 font-sans text-foreground antialiased">
      <main className="mx-auto max-w-6xl px-5 pb-20 pt-12 sm:px-6 md:pt-10">{content}</main>
      <Footer />
    </div>
  );
};

export default GiftCardThanks;
