import { createRoot } from "react-dom/client";
import { WidgetContainer } from "./components/widget-container";
import { attachWidgetShadow } from "./shadow";
import { initRefRef, ownsWidget } from "@/lib/refref";
import { widgetStore } from "@/lib/store";

// Each init owns its own target, panel state and trigger listeners. Remove
// the previous host as soon as init begins, even if the new request fails.
function mountWidget() {
  const { mount } = widgetStore.getState();
  const target = typeof mount === "string" ? document.querySelector(mount) : mount;
  if (typeof mount === "string" && !target) console.warn("RefRef: no element matches mount.");
  const host = document.createElement("div");
  const root = createRoot(attachWidgetShadow(host));
  (target ?? document.body).appendChild(host);
  root.render(<WidgetContainer />);
  return () => {
    root.unmount();
    host.remove();
  };
}

function setupWidget() {
  let unmount: (() => void) | undefined;
  function sync(initialized: boolean) {
    if (!initialized) {
      unmount?.();
      unmount = undefined;
      return;
    }
    try {
      unmount = mountWidget();
    } catch {
      console.warn("Widget mounting failed");
    }
  }
  initRefRef();
  widgetStore.subscribe((state, previous) => {
    if (state.initialized !== previous.initialized) sync(state.initialized);
  });
  sync(widgetStore.getState().initialized);
}

if (ownsWidget) {
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", setupWidget, { once: true });
  else setupWidget();
}
