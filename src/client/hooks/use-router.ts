import { useState, useEffect, useCallback } from "preact/hooks";
import { shouldRedirectToScheduleOffline } from "../offline";
import {
  handleLayerPopState,
  isAccountingExcludedPath,
  prepareHistoryForNavigation,
} from "../../lib/backNavigation";
import type { View } from "../types";

export interface RouteState {
  view: View;
  id: string | null;
}

const VIEW_ROUTES: Record<string, View> = {
  "": "dashboard",
  "dashboard": "dashboard",
  "dispatch": "dispatch",
  "field": "field",
  "timesheets": "timesheets",
  "schedule": "schedule",
  "jobs": "jobs",
  "customers": "customers",
  "assets": "assets",
  "technicians": "technicians",
  "services": "services",
  "invoices": "invoices",
  "materials": "materials",
  "pricebook": "pricebook",
  "quotes": "quotes",
  "parts-queue": "parts-queue",
  "recurring": "recurring",
  "analytics": "analytics",
  "messages": "messages",
  "portal": "portal",
  "rate": "rate",
  "payment-complete": "payment-complete",
  "settings": "settings",
  "users": "users",
  "users-roles": "users-roles",
  "audit-log": "audit-log",
  "accounting": "accounting",
  "login": "login",
  "reset-password": "reset-password",
};

function parseRoute(path: string): RouteState {
  const clean = path.split("?")[0].split("#")[0].replace(/^\/+|\/+$/g, "");
  const segments = clean.split("/");
  const viewKey = segments[0] || "";
  const view = VIEW_ROUTES[viewKey] || "dashboard";
  const id =
    view === "accounting"
      ? null
      : view === "settings"
        ? segments.slice(1).join("/") || null
        : segments[1] || null;
  return { view, id };
}

export function useRouter() {
  const [route, setRoute] = useState<RouteState>(() => {
    if (
      !isAccountingExcludedPath(window.location.pathname) &&
      shouldRedirectToScheduleOffline(window.location.pathname, !navigator.onLine)
    ) {
      window.history.replaceState({ __rikinRoute: "/schedule" }, "", "/schedule");
      return parseRoute("/schedule");
    }
    return parseRoute(window.location.pathname);
  });

  const navigate = useCallback((to: string) => {
    const plan = prepareHistoryForNavigation("push", to);
    if (isAccountingExcludedPath(window.location.pathname) && isAccountingExcludedPath(to)) {
      // Never rewrite embedded Bigcapital sub-routes inside Rikin's SPA history
      setRoute(parseRoute(to));
      return;
    }
    if (!plan) {
      window.history.pushState(null, "", to);
    } else if (plan.method === "replaceState") {
      window.history.replaceState(plan.state, "", to);
    } else {
      window.history.pushState(plan.state, "", to);
    }
    setRoute(parseRoute(to));
    window.dispatchEvent(new CustomEvent("rikin:route-change"));
  }, []);

  const replace = useCallback((to: string) => {
    const plan = prepareHistoryForNavigation("replace", to);
    if (isAccountingExcludedPath(window.location.pathname) && isAccountingExcludedPath(to)) {
      setRoute(parseRoute(to));
      return;
    }
    window.history.replaceState(plan?.state ?? null, "", to);
    setRoute(parseRoute(to));
    window.dispatchEvent(new CustomEvent("rikin:route-change"));
  }, []);

  useEffect(() => {
    const handler = () => {
      const popResult = handleLayerPopState();
      if (popResult.ignoreRouteChange) return;
      if (isAccountingExcludedPath(window.location.pathname)) {
        // Do not rewrite or corrupt Rikin's route state when navigating Back inside /accounting/*
        setRoute((prev) => (prev.view === "accounting" ? prev : { view: "accounting", id: null }));
        return;
      }
      setRoute(parseRoute(window.location.pathname));
    };
    window.addEventListener("popstate", handler);
    return () => window.removeEventListener("popstate", handler);
  }, []);

  return { ...route, navigate, replace };
}
