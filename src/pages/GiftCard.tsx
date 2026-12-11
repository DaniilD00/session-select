import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Check, Loader2, Lock } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Footer } from "@/components/landing/Footer";
import { SectionHeading } from "@/components/landing/SectionHeading";
import { GiftCardPreview } from "@/components/giftcard/GiftCardPreview";
import { TurnstileWidget, isCaptchaEnabled } from "@/components/booking/TurnstileWidget";
import { useSiteLocation } from "@/contexts/LocationContext";
import { useToast } from "@/hooks/use-toast";
import { supabase } from "@/integrations/supabase/client";
import {
  GIFT_CARD_MAX_AMOUNT,
  GIFT_CARD_MIN_AMOUNT,
  GIFT_CARD_PRESETS,
  GIFT_TEXT_LIMITS,
  isValidGiftCardAmount,
  readFunctionError,
} from "@/lib/giftCard";
import { cn } from "@/lib/utils";

// Same pattern as the booking form and create-giftcard-payment.
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DEFAULT_PRESET = 500;

// "Whole kronor only": digits and nothing else. "7.5", "1e3" and "-100" are
// rejected instead of being quietly turned into another number.
function parseCustomAmount(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d{1,5}$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return isValidGiftCardAmount(n) ? n : null;
}

const GiftCard = () => {
  const { t, i18n } = useTranslation();
  const { config, to: lp } = useSiteLocation();
  const { toast } = useToast();

  const [useCustom, setUseCustom] = useState(false);
  const [preset, setPreset] = useState<number>(DEFAULT_PRESET);
  const [customText, setCustomText] = useState("");
  const [email, setEmail] = useState("");
  const [recipientName, setRecipientName] = useState("");
  const [senderName, setSenderName] = useState("");
  const [message, setMessage] = useState("");
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [captchaToken, setCaptchaToken] = useState<string | null>(null);
  const [captchaKey, setCaptchaKey] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  // Inline errors appear after the field was left once, or on a submit attempt.
  const [touched, setTouched] = useState({ custom: false, email: false, terms: false });

  const customRef = useRef<HTMLInputElement>(null);
  const emailRef = useRef<HTMLInputElement>(null);

  const amount = useCustom ? parseCustomAmount(customText) : preset;
  const trimmedEmail = email.trim();
  const emailValid = EMAIL_REGEX.test(trimmedEmail);

  const customError = useCustom && touched.custom && amount === null;
  const emailError = touched.email && !emailValid;
  const termsError = touched.terms && !termsAccepted;

  const range = { min: GIFT_CARD_MIN_AMOUNT, max: GIFT_CARD_MAX_AMOUNT };
  const rawInfo = t("giftCard.info.items", { returnObjects: true });
  const infoItems = Array.isArray(rawInfo) ? (rawInfo as string[]) : [];

  const resetCaptcha = () => {
    if (!isCaptchaEnabled) return;
    setCaptchaToken(null);
    setCaptchaKey((k) => k + 1);
  };

  // Coming back from Stripe with the browser's Back button can restore this page
  // from the back/forward cache, frozen mid-submit with a used (single-use)
  // Turnstile token. Reset both so the buyer can submit again.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      setSubmitting(false);
      if (isCaptchaEnabled) {
        setCaptchaToken(null);
        setCaptchaKey((k) => k + 1);
      }
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  const errorMessage = (serverError?: string) => {
    const msg = (serverError ?? "").toLowerCase();
    if (msg.includes("too many")) return t("giftCard.errors.rateLimited");
    if (msg.includes("captcha")) return t("giftCard.errors.captcha");
    return t("giftCard.errors.generic");
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;

    setTouched({ custom: true, email: true, terms: true });
    if (amount === null) {
      customRef.current?.focus();
      return;
    }
    if (!emailValid) {
      emailRef.current?.focus();
      return;
    }
    if (!termsAccepted) return;

    if (isCaptchaEnabled && !captchaToken) {
      toast({
        title: t("booking.captchaRequired"),
        description: t("booking.captchaRequiredDesc"),
        variant: "destructive",
      });
      return;
    }

    setSubmitting(true);
    try {
      const { data, error } = await supabase.functions.invoke("create-giftcard-payment", {
        body: {
          amount,
          email: trimmedEmail,
          recipientName,
          senderName,
          message,
          language: i18n.language === "en" ? "en" : "sv",
          captchaToken,
          termsAccepted,
        },
      });

      if (error) {
        const info = await readFunctionError(error);
        throw new Error(info.error ?? "");
      }
      if (!data?.url || typeof data.url !== "string") {
        throw new Error("No checkout URL received");
      }
      // Stripe Checkout. The button stays disabled: the page is being left.
      window.location.href = data.url;
    } catch (err) {
      console.error("Gift card purchase error:", err);
      resetCaptcha();
      toast({
        title: t("giftCard.errors.title"),
        description: errorMessage(err instanceof Error ? err.message : undefined),
        variant: "destructive",
      });
      setSubmitting(false);
    }
  };

  const counter = (value: string, max: number) => (
    <span className="text-xs tabular-nums text-muted-foreground" aria-hidden="true">
      {value.length}/{max}
    </span>
  );

  return (
    <div className="theme-venue min-h-screen bg-background pt-24 font-sans text-foreground antialiased">
      <main className="mx-auto max-w-6xl px-5 pb-20 pt-6 sm:px-6 md:pt-10">
        <SectionHeading
          align="left"
          eyebrow={t("giftCard.eyebrow")}
          title={t("giftCard.title")}
          subtitle={t("giftCard.subtitle", { city: config.city })}
          className="max-w-3xl"
        />

        <div className="mt-10 grid gap-10 lg:grid-cols-[minmax(0,1fr)_minmax(0,26rem)] lg:items-start lg:gap-14">
          {/* Preview first on phones, sticky beside the form on desktop. */}
          <div className="lg:sticky lg:top-28 lg:order-2">
            <GiftCardPreview
              amount={amount}
              recipientName={recipientName}
              senderName={senderName}
              message={message}
              className="mx-auto max-w-md lg:max-w-none"
            />

            <section aria-labelledby="gift-info-title" className="mx-auto mt-6 max-w-md rounded-2xl border border-border bg-card/60 p-5 lg:max-w-none">
              <h2 id="gift-info-title" className="text-sm font-semibold uppercase tracking-wider text-muted-foreground">
                {t("giftCard.info.title")}
              </h2>
              <ul className="mt-3 space-y-2.5">
                {infoItems.map((item) => (
                  <li key={item} className="flex items-start gap-3 text-sm text-foreground/90">
                    <Check className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
                    {item}
                  </li>
                ))}
              </ul>
            </section>
          </div>

          <form onSubmit={handleSubmit} noValidate className="space-y-8 lg:order-1">
            <fieldset className="space-y-3">
              <legend className="text-sm font-semibold text-foreground">{t("giftCard.form.amountLegend")}</legend>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                {GIFT_CARD_PRESETS.map((value) => {
                  const selected = !useCustom && preset === value;
                  return (
                    <button
                      key={value}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => {
                        setUseCustom(false);
                        setPreset(value);
                      }}
                      className={cn(
                        "h-12 rounded-xl border px-4 text-base font-semibold tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
                        selected
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-border bg-card/60 text-foreground hover:border-primary/60"
                      )}
                    >
                      {t("giftCard.form.amountValue", { amount: value })}
                    </button>
                  );
                })}
                <button
                  type="button"
                  aria-pressed={useCustom}
                  onClick={() => {
                    setUseCustom(true);
                    customRef.current?.focus();
                  }}
                  className={cn(
                    "h-12 rounded-xl border px-4 text-base font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
                    useCustom
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border bg-card/60 text-foreground hover:border-primary/60"
                  )}
                >
                  {t("giftCard.form.customAmount")}
                </button>
              </div>

              {useCustom && (
                <div className="space-y-1.5">
                  <Label htmlFor="gift-custom-amount">{t("giftCard.form.customAmountLabel")}</Label>
                  <Input
                    ref={customRef}
                    id="gift-custom-amount"
                    inputMode="numeric"
                    autoComplete="off"
                    maxLength={5}
                    placeholder={t("giftCard.form.customAmountPlaceholder")}
                    value={customText}
                    onChange={(e) => setCustomText(e.target.value)}
                    onBlur={() => setTouched((s) => ({ ...s, custom: true }))}
                    aria-invalid={customError || undefined}
                    aria-describedby="gift-custom-amount-hint"
                    className={cn("h-12 text-base", customError && "border-destructive focus-visible:ring-destructive")}
                  />
                  <p
                    id="gift-custom-amount-hint"
                    role={customError ? "alert" : undefined}
                    className={cn("text-sm", customError ? "text-destructive" : "text-muted-foreground")}
                  >
                    {customError ? t("giftCard.form.customAmountError", range) : t("giftCard.form.customAmountHint", range)}
                  </p>
                </div>
              )}
            </fieldset>

            <div className="space-y-1.5">
              <Label htmlFor="gift-email">{t("giftCard.form.emailLabel")}</Label>
              <Input
                ref={emailRef}
                id="gift-email"
                type="email"
                inputMode="email"
                autoComplete="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                onBlur={() => setTouched((s) => ({ ...s, email: true }))}
                aria-invalid={emailError || undefined}
                aria-describedby="gift-email-hint"
                className={cn("h-12 text-base", emailError && "border-destructive focus-visible:ring-destructive")}
              />
              <p
                id="gift-email-hint"
                role={emailError ? "alert" : undefined}
                className={cn("text-sm", emailError ? "text-destructive" : "text-muted-foreground")}
              >
                {emailError ? t("giftCard.form.emailError") : t("giftCard.form.emailHint")}
              </p>
            </div>

            <div className="grid gap-6 sm:grid-cols-2">
              <div className="space-y-1.5">
                <div className="flex items-baseline justify-between gap-2">
                  <Label htmlFor="gift-recipient">
                    {t("giftCard.form.recipientLabel")}{" "}
                    <span className="font-normal text-muted-foreground">({t("giftCard.form.optional")})</span>
                  </Label>
                  {counter(recipientName, GIFT_TEXT_LIMITS.recipientName)}
                </div>
                <Input
                  id="gift-recipient"
                  autoComplete="off"
                  maxLength={GIFT_TEXT_LIMITS.recipientName}
                  placeholder={t("giftCard.form.recipientPlaceholder")}
                  value={recipientName}
                  onChange={(e) => setRecipientName(e.target.value)}
                  className="h-12 text-base"
                />
              </div>
              <div className="space-y-1.5">
                <div className="flex items-baseline justify-between gap-2">
                  <Label htmlFor="gift-sender">
                    {t("giftCard.form.senderLabel")}{" "}
                    <span className="font-normal text-muted-foreground">({t("giftCard.form.optional")})</span>
                  </Label>
                  {counter(senderName, GIFT_TEXT_LIMITS.senderName)}
                </div>
                <Input
                  id="gift-sender"
                  autoComplete="name"
                  maxLength={GIFT_TEXT_LIMITS.senderName}
                  placeholder={t("giftCard.form.senderPlaceholder")}
                  value={senderName}
                  onChange={(e) => setSenderName(e.target.value)}
                  className="h-12 text-base"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-baseline justify-between gap-2">
                <Label htmlFor="gift-message">
                  {t("giftCard.form.messageLabel")}{" "}
                  <span className="font-normal text-muted-foreground">({t("giftCard.form.optional")})</span>
                </Label>
                {counter(message, GIFT_TEXT_LIMITS.message)}
              </div>
              <Textarea
                id="gift-message"
                rows={4}
                maxLength={GIFT_TEXT_LIMITS.message}
                placeholder={t("giftCard.form.messagePlaceholder")}
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                className="text-base"
              />
            </div>

            <div
              className={cn(
                "flex items-start gap-3 rounded-xl border bg-card/60 p-4 transition-colors",
                termsError ? "border-destructive bg-destructive/5" : "border-border"
              )}
            >
              <Checkbox
                id="gift-terms"
                checked={termsAccepted}
                onCheckedChange={(v) => {
                  setTermsAccepted(v === true);
                  setTouched((s) => ({ ...s, terms: true }));
                }}
                aria-invalid={termsError || undefined}
                className={cn("mt-0.5", termsError && "border-destructive")}
              />
              <div className="space-y-1">
                <Label htmlFor="gift-terms" className="text-sm font-medium leading-snug">
                  {t("giftCard.form.termsPrefix")}
                  <Link
                    to={lp("/anvandarvillkor")}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-semibold text-primary underline-offset-4 hover:underline"
                  >
                    {t("giftCard.form.termsLink")}
                  </Link>
                </Label>
                {termsError && (
                  <p role="alert" className="text-sm text-destructive">
                    {t("giftCard.form.termsError")}
                  </p>
                )}
              </div>
            </div>

            {/* Anti-bot verification (only rendered when Turnstile is configured) */}
            <TurnstileWidget key={captchaKey} action="giftcard" onToken={setCaptchaToken} />

            <div className="space-y-3">
              <Button
                type="submit"
                disabled={submitting}
                size="lg"
                className="h-14 w-full rounded-full text-base font-semibold shadow-[0_0_40px_-10px_hsl(var(--primary)/0.8)] hover:bg-primary hover:brightness-110"
              >
                {submitting ? (
                  <>
                    <Loader2 className="h-5 w-5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                    {t("giftCard.form.submitting")}
                  </>
                ) : amount === null ? (
                  t("giftCard.form.submitNoAmount")
                ) : (
                  t("giftCard.form.submit", { amount })
                )}
              </Button>
              <p className="flex items-center justify-center gap-2 text-xs text-muted-foreground">
                <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                {t("giftCard.form.secure")}
              </p>
            </div>
          </form>
        </div>
      </main>
      <Footer />
    </div>
  );
};

export default GiftCard;
