import { useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { CheckCircle2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { supabase } from "@/integrations/supabase/client";
import {
  formatGiftCardCodeInput,
  giftCardInputCaret,
  normalizeGiftCardCode,
  previewGiftCardDeduction,
} from "@/lib/giftCard";

export interface AppliedGiftCard {
  code: string;
  // Money the guest can use on this booking: the card's balance plus any part
  // of it held by their own abandoned checkouts (create-payment frees those
  // first). The server recalculates; this only drives the preview.
  balance: number;
  expiresAt: string;
}

interface GiftCardFieldProps {
  price: number;
  applied: AppliedGiftCard | null;
  onApply: (card: AppliedGiftCard) => void;
  onRemove: () => void;
}

const CHECK_ERROR_REASONS = ["not_found", "expired", "empty", "rate_limited"];

export const GiftCardField = ({ price, applied, onApply, onRemove }: GiftCardFieldProps) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [errorReason, setErrorReason] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const caretRef = useRef<number | null>(null);

  // Formatting adds or removes dashes, which would throw the caret to the end;
  // put it back after the same code character.
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (caretRef.current !== null && el && document.activeElement === el) {
      el.setSelectionRange(caretRef.current, caretRef.current);
    }
    caretRef.current = null;
  }, [input]);

  const handleApply = async () => {
    const code = normalizeGiftCardCode(input);
    if (!code || loading) return;
    setLoading(true);
    setErrorReason(null);
    try {
      const { data, error } = await supabase.functions.invoke("check-gift-card", {
        body: { code },
      });
      if (error) throw error;
      if (data?.valid) {
        onApply({
          code,
          balance: Number(data.balance) + Number(data.held ?? 0),
          expiresAt: data.expiresAt,
        });
        setInput("");
      } else {
        setErrorReason(CHECK_ERROR_REASONS.includes(data?.reason) ? data.reason : "unknown");
      }
    } catch {
      setErrorReason("unknown");
    } finally {
      setLoading(false);
    }
  };

  if (applied) {
    const { deducted } = previewGiftCardDeduction(applied.balance, price);
    return (
      <div className="flex items-center justify-between gap-3 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2">
        <p className="flex items-center gap-2 text-sm font-medium text-emerald-700 dark:text-emerald-400">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          {t("booking.giftCard.summary", {
            balance: applied.balance,
            deducted,
            left: applied.balance - deducted,
          })}
        </p>
        <button
          type="button"
          onClick={onRemove}
          className="shrink-0 text-xs font-medium text-muted-foreground underline-offset-4 hover:underline"
        >
          {t("booking.giftCard.remove")}
        </button>
      </div>
    );
  }

  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="text-sm text-muted-foreground underline decoration-muted-foreground/40 underline-offset-4 transition-colors hover:text-foreground hover:decoration-foreground"
      >
        {t("booking.giftCard.toggle")}
      </button>
      {open && (
        <div className="mt-3 space-y-2">
          <div className="flex gap-2 max-sm:flex-col">
            <Input
              ref={inputRef}
              placeholder={t("booking.giftCard.placeholder")}
              aria-label={t("booking.giftCard.codeLabel")}
              value={input}
              data-cs-mask
              autoComplete="off"
              autoCapitalize="characters"
              autoCorrect="off"
              spellCheck={false}
              onChange={(e) => {
                const raw = e.target.value;
                caretRef.current = giftCardInputCaret(raw, e.target.selectionStart ?? raw.length);
                setInput(formatGiftCardCodeInput(raw));
                if (errorReason) setErrorReason(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void handleApply();
                }
              }}
              aria-invalid={errorReason ? true : undefined}
              className={errorReason ? "border-destructive focus-visible:ring-destructive" : undefined}
            />
            <Button type="button" disabled={loading || !input.trim()} onClick={() => void handleApply()}>
              {t("booking.giftCard.apply")}
            </Button>
          </div>
          {errorReason && (
            <p role="alert" className="text-sm text-destructive">
              {t(`booking.giftCard.errors.${errorReason}`)}
            </p>
          )}
        </div>
      )}
    </div>
  );
};
