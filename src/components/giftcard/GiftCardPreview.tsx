import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useSiteLocation } from "@/contexts/LocationContext";
import {
  GIFT_TEXT_LIMITS,
  cleanGiftText,
  computeGiftCardExpiry,
  formatGiftCardCode,
  printedExpiryDate,
} from "@/lib/giftCard";
import { cn } from "@/lib/utils";

const PLACEHOLDER_CODE = "XXXX-XXXX-XXXX-XXXX";

interface GiftCardPreviewProps {
  /** Whole SEK, or null while the amount is not (yet) valid. */
  amount: number | null;
  recipientName?: string;
  senderName?: string;
  message?: string;
  /** Normalized code of a real, paid card. Without it a placeholder is shown. */
  code?: string;
  /** ISO expiry of a real card. Without it: today + 2 years, as for a card bought now. */
  expiresAt?: string;
  /** Till / Från / greeting. Off where those are not known (the thank-you page). */
  showPersonal?: boolean;
  className?: string;
}

// The card as the buyer will get it in the PDF. It is dark in both site
// themes on purpose (the email and the PDF are dark too), so every colour here
// is fixed instead of reading the theme tokens.
export function GiftCardPreview({
  amount,
  recipientName,
  senderName,
  message,
  code,
  expiresAt,
  showPersonal = true,
  className,
}: GiftCardPreviewProps) {
  const { t } = useTranslation();
  const { config } = useSiteLocation();

  // Same cleaning as the server applies before printing, so the preview wraps
  // and trims text exactly like the PDF will.
  const to = cleanGiftText(recipientName, GIFT_TEXT_LIMITS.recipientName);
  const from = cleanGiftText(senderName, GIFT_TEXT_LIMITS.senderName);
  const greeting = cleanGiftText(message, GIFT_TEXT_LIMITS.message);

  const validUntil = useMemo(
    () => printedExpiryDate(expiresAt ?? computeGiftCardExpiry(new Date())),
    [expiresAt]
  );

  const isPlaceholder = !code;
  const shownCode = code ? formatGiftCardCode(code) : PLACEHOLDER_CODE;

  return (
    <div
      role="group"
      aria-label={t("giftCard.preview.label")}
      className={cn(
        "relative isolate w-full overflow-hidden rounded-2xl border border-white/10 bg-[#050816] text-white shadow-[0_24px_60px_-24px_rgba(14,165,233,0.55)]",
        className
      )}
    >
      {/* LED-floor grid, kept faint so text stays readable. */}
      <div
        aria-hidden="true"
        className="absolute inset-0 -z-10 opacity-60"
        style={{
          backgroundImage:
            "linear-gradient(rgba(255,255,255,0.05) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,0.05) 1px, transparent 1px)",
          backgroundSize: "18px 18px",
        }}
      />
      <div
        aria-hidden="true"
        className="absolute -right-16 -top-16 -z-10 h-56 w-56 rounded-full bg-[#8b5cf6]/25 blur-3xl"
      />

      <div className="flex items-center justify-between gap-3 bg-gradient-to-r from-[#0284c7] to-[#7c3aed] px-5 py-3.5">
        <img
          src="/Kopia%20av%20Logotyp_transparent.png"
          alt=""
          width={1183}
          height={556}
          className="h-10 w-auto"
        />
        <span className="text-xs font-bold uppercase tracking-[0.22em] text-white">
          {t("giftCard.preview.title")}
        </span>
      </div>

      <div className="space-y-5 px-5 pb-5 pt-5">
        <p className="font-display text-5xl font-bold leading-none tracking-tight text-[#22d3ee]">
          {t("giftCard.form.amountValue", { amount: amount ?? "–" })}
        </p>

        {showPersonal && (
          <>
            <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
              <div className="min-w-0">
                <dt className="text-xs uppercase tracking-wider text-white/55">{t("giftCard.preview.to")}</dt>
                <dd className={cn("break-words font-medium", !to && "text-white/35")}>{to ?? "–"}</dd>
              </div>
              <div className="min-w-0">
                <dt className="text-xs uppercase tracking-wider text-white/55">{t("giftCard.preview.from")}</dt>
                <dd className={cn("break-words font-medium", !from && "text-white/35")}>{from ?? "–"}</dd>
              </div>
            </dl>

            <p className="min-h-[2.75rem] break-words text-sm italic leading-snug text-white/80">
              {greeting ? `”${greeting}”` : null}
            </p>
          </>
        )}

        <div className="rounded-xl border border-dashed border-[#22d3ee]/45 bg-[#22d3ee]/[0.06] px-3 py-3 text-center">
          <p
            data-cs-mask
            className={cn(
              "whitespace-nowrap font-mono text-[clamp(0.8125rem,4.4vw,1.0625rem)] font-bold tracking-[0.1em] sm:text-xl sm:tracking-[0.14em]",
              isPlaceholder ? "text-white/45" : "text-[#22d3ee]"
            )}
          >
            {shownCode}
          </p>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs text-white/60">
          <span>{t("giftCard.preview.validUntil", { date: validUntil })}</span>
          <span>{t("giftCard.preview.venue", { city: config.city })}</span>
        </div>
      </div>
    </div>
  );
}
