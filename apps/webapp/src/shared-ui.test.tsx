// @vitest-environment jsdom
import { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { TimelineIndicator } from "@refref/ui/components/ui/timeline";

it("indicatorSlot: preserves the interactive child, both handlers and the decorative default", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const child = createRef<HTMLButtonElement>();
  const clicks: string[] = [];
  try {
    await act(async () => root.render(
      <TimelineIndicator
        aria-hidden={false}
        className="timeline-point"
        onClick={() => clicks.push("indicator")}
        render={<button ref={child} type="button" id="now" aria-label="Current step"
          className="native" onClick={() => clicks.push("child")} />}
      />,
    ));
    const button = child.current!;
    expect(host.firstElementChild).toBe(button);
    expect(button.id).toBe("now");
    expect(button.getAttribute("aria-hidden")).toBe("false");
    expect(button.getAttribute("aria-label")).toBe("Current step");
    expect(button.dataset.slot).toBe("timeline-indicator");
    expect(button.classList.contains("native")).toBe(true);
    expect(button.classList.contains("timeline-point")).toBe(true);
    await act(async () => button.click());
    expect(clicks).toEqual(["child", "indicator"]);
    await act(async () => root.render(<TimelineIndicator>Step</TimelineIndicator>));
    expect(host.firstElementChild?.tagName).toBe("DIV");
    expect(host.firstElementChild?.getAttribute("aria-hidden")).toBe("true");
    expect(host.firstElementChild?.textContent).toBe("Step");
    expect(child.current).toBeNull();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
