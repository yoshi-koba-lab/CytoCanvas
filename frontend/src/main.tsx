import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App.tsx";
import ErrorBoundary from "./components/ErrorBoundary.tsx";
import { installUISize } from "./store/prefs.ts";
import "./styles.css";

const el = document.getElementById("root");
if (!el) throw new Error("#root がありません");

installUISize();
createRoot(el).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
