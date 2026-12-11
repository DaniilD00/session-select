import { Toaster } from "@/components/ui/toaster";
import { Toaster as Sonner } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Routes, Route, Navigate, useLocation } from "react-router-dom";
import { lazy, Suspense, ReactNode } from "react";
import Index from "./pages/Index";
import NotFound from "./pages/NotFound";
import "./i18n/config";
import { LanguageSwitcher } from "./components/LanguageSwitcher";
import { Navbar } from "./components/Navbar";
import { CookieConsent } from "./components/CookieConsent";
import { LocationProvider } from "./contexts/LocationContext";
import { LocationSuggestionBanner } from "./components/LocationSuggestionBanner";
import { LocationClosedOverlay } from "./components/LocationClosedOverlay";

// Lazy-loaded routes (not needed on initial page load)
const BookingSuccess = lazy(() => import("./pages/BookingSuccess"));
const StayTuned = lazy(() => import("./pages/StayTuned"));
const AdminWaitlist = lazy(() => import("./pages/AdminWaitlist"));
const AdminSchedule = lazy(() => import("./pages/AdminSchedule"));
const Discount = lazy(() => import("./pages/Discount"));
const Unsubscribe = lazy(() => import("./pages/Unsubscribe"));
const PrivacyPolicy = lazy(() => import("./pages/PrivacyPolicy"));
const TermsOfService = lazy(() => import("./pages/TermsOfService"));
const BookingPolicy = lazy(() => import("./pages/BookingPolicy"));
const Review = lazy(() => import("./pages/Review"));
const GiftCard = lazy(() => import("./pages/GiftCard"));
const GiftCardThanks = lazy(() => import("./pages/GiftCardThanks"));

const queryClient = new QueryClient();

const s = (node: ReactNode) => (
  <Suspense fallback={<div className="min-h-screen" />}>{node}</Suspense>
);

// Public pages shared by every location. Rendered at the root (Solna) and again
// under "/ronneby" (Ronneby). The LocationProvider derives which location is
// active from the path, so the same elements render location-specific content.
const publicRoutes: { path: string; element: ReactNode }[] = [
  { path: "/", element: <Index /> },
  { path: "/launch", element: s(<StayTuned />) },
  { path: "/discount", element: s(<Discount />) },
  { path: "/booking-success", element: s(<BookingSuccess />) },
  { path: "/unsubscribe", element: s(<Unsubscribe />) },
  { path: "/integritetspolicy", element: s(<PrivacyPolicy />) },
  { path: "/anvandarvillkor", element: s(<TermsOfService />) },
  { path: "/bokningspolicy", element: s(<BookingPolicy />) },
  { path: "/review", element: s(<Review />) },
  { path: "/presentkort", element: s(<GiftCard />) },
  { path: "/presentkort/tack", element: s(<GiftCardThanks />) },
];

const withPrefix = (prefix: string, path: string) =>
  path === "/" ? prefix : `${prefix}${path}`;

// Solna is permanently closed, so its indexable pages (home + policies) now
// redirect to Ronneby's — the same moves scripts/prerender-routes.ts bakes into
// the static HTML for crawlers. Solna's token pages (review, unsubscribe,
// booking-success, …) stay live so links in already-sent emails keep working.
// Gift cards are Ronneby only, so their pages never render on the Solna root.
const SOLNA_REDIRECTS: Record<string, string> = {
  "/": "/ronneby/",
  "/integritetspolicy": "/ronneby/integritetspolicy/",
  "/anvandarvillkor": "/ronneby/anvandarvillkor/",
  "/bokningspolicy": "/ronneby/bokningspolicy/",
  "/presentkort": "/ronneby/presentkort/",
  "/presentkort/tack": "/ronneby/presentkort/tack/",
};

const solnaElement = (path: string, element: ReactNode) =>
  SOLNA_REDIRECTS[path] ? <Navigate to={SOLNA_REDIRECTS[path]} replace /> : element;

// "/solna" is an alias for the root Solna site — redirect so the root stays
// canonical for SEO instead of duplicating content.
const RedirectStripPrefix = ({ prefix }: { prefix: string }) => {
  const { pathname, search, hash } = useLocation();
  const target = pathname.slice(prefix.length) || "/";
  return <Navigate to={`${target}${search}${hash}`} replace />;
};

const App = () => (
  <QueryClientProvider client={queryClient}>
    <TooltipProvider>
      <Toaster />
      <Sonner />
      <BrowserRouter>
        <LocationProvider>
          <CookieConsent />
          <LanguageSwitcher />
          <Navbar />
          <LocationSuggestionBanner />
          <LocationClosedOverlay />
          <Routes>
            {/* Solna (root) — closed; indexable pages redirect to Ronneby */}
            {publicRoutes.map((r) => (
              <Route key={`solna${r.path}`} path={r.path} element={solnaElement(r.path, r.element)} />
            ))}

            {/* Ronneby */}
            {publicRoutes.map((r) => (
              <Route
                key={`ronneby${r.path}`}
                path={withPrefix("/ronneby", r.path)}
                element={r.element}
              />
            ))}

            {/* "/solna" alias -> root */}
            <Route path="/solna" element={<Navigate to="/ronneby/" replace />} />
            <Route path="/solna/*" element={<RedirectStripPrefix prefix="/solna" />} />

            {/* Admin (location passed explicitly per route) */}
            <Route path="/admin" element={s(<AdminWaitlist locationId="solna" />)} />
            <Route path="/admin-ronneby" element={s(<AdminWaitlist locationId="ronneby" />)} />
            <Route path="/admin101" element={s(<AdminSchedule locationId="solna" />)} />
            <Route path="/admin102" element={s(<AdminSchedule locationId="ronneby" />)} />

            {/* ADD ALL CUSTOM ROUTES ABOVE THE CATCH-ALL "*" ROUTE */}
            <Route path="*" element={<NotFound />} />
          </Routes>
        </LocationProvider>
      </BrowserRouter>
    </TooltipProvider>
  </QueryClientProvider>
);

export default App;
