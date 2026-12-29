import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import Overlay from "./Overlay";
import { OVERLAY_TOP_BAND_HEIGHT, OVERLAY_TOP_BAND_MAX_WIDTH } from "./contract";

if (typeof document !== "undefined" && !document.querySelector('link[rel="icon"]')) {
  const icon = document.createElement("link");
  icon.rel = "icon";
  icon.href = "data:,";
  document.head.append(icon);
}

/**
 * The top-left corner is a fixed strip; publish it for `overlay.css`. The bar
 * and controls scale with the window in CSS, and Rust mirrors the bar formula
 * for the exposed window region.
 */
const root = document.documentElement;
root.style.setProperty("--ov-top-h", `${OVERLAY_TOP_BAND_HEIGHT}px`);
root.style.setProperty("--ov-top-max-w", `${OVERLAY_TOP_BAND_MAX_WIDTH}px`);

const rootElement = document.getElementById("overlay-root");
if (!rootElement) {
  throw new Error("Overlay root element #overlay-root was not found");
}

createRoot(rootElement).render(
  <StrictMode>
    <Overlay />
  </StrictMode>,
);
