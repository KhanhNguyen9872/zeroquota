import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { I18nProvider } from "./lib/i18n";
import { installGlobalErrorHandlers } from "./lib/errorReporter";
import { isHostedPwa } from "./lib/bridge";
import "./index.css";

installGlobalErrorHandlers();

if (typeof window !== "undefined" && !("__TAURI_INTERNALS__" in window) && isHostedPwa()) {
  const win = window as Window & { __zqDeferredInstallPrompt?: Event | null };
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    win.__zqDeferredInstallPrompt = e;
    window.dispatchEvent(new Event("zq:pwa-install-available"));
  });
  window.addEventListener("appinstalled", () => {
    win.__zqDeferredInstallPrompt = null;
  });
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <I18nProvider>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </I18nProvider>
  </React.StrictMode>
);

if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      import("@tauri-apps/api/core")
        .then(({ invoke }) => invoke("show_main_window"))
        .catch(() => {});
    });
  });
} else if (isHostedPwa() && "serviceWorker" in navigator) {
  navigator.serviceWorker.register("./sw.js").catch(() => {});
}
