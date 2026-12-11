import { render } from "preact";
import { App } from "./app";
import { prepareOfflineSupport } from "./offline";
import { initDisplayPreferences } from "./preferences";
import { GMP_QUOTA_EVENT } from "./maps/google-loader";
import "./tokens.css";
import "./styles.css";

initDisplayPreferences();

// Register early Google Maps Demo Key quota / auth failure listeners before Maps JS loads
if (typeof window !== "undefined") {
  (window as unknown as { gm_authFailure?: () => void }).gm_authFailure = () => {
    window.dispatchEvent(new CustomEvent(GMP_QUOTA_EVENT));
  };
  const origConsoleError = console.error.bind(console);
  console.error = (...args: unknown[]) => {
    const joined = args.map((a) => (typeof a === "string" ? a : "")).join(" ");
    if (
      joined.includes("OverQuotaMapError") ||
      joined.includes("QuotaExceededError") ||
      joined.includes("OVER_QUERY_LIMIT")
    ) {
      window.dispatchEvent(new CustomEvent(GMP_QUOTA_EVENT));
    }
    origConsoleError(...args);
  };
}

void prepareOfflineSupport();
render(<App />, document.getElementById("app")!);
