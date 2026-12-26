import type { FormManager } from "./FormManager.js";
import type { AutoAttachMode } from "./types.js";

export class DOMObserver {
  private observer?: MutationObserver;
  private readonly forms: FormManager;
  private readonly mode: AutoAttachMode;
  private readonly getCode: () => string | undefined;

  constructor(forms: FormManager, mode: AutoAttachMode, getCode: () => string | undefined) {
    this.forms = forms;
    this.mode = mode;
    this.getCode = getCode;
  }

  private ready = () => {
    const code = this.getCode();
    if (code) this.forms.attachToAll(this.mode, code);
    this.start();
  };

  start(): void {
    if (this.mode === "false" || this.observer || !this.getCode()) return;
    if (!document.body) {
      document.addEventListener("DOMContentLoaded", this.ready, { once: true });
      return;
    }
    this.observer = new MutationObserver((changes) => {
      const code = this.getCode();
      if (!code) return;
      for (const change of changes) {
        for (const node of change.removedNodes) {
          if (!(node instanceof Element) || node.isConnected) continue;
          if (node instanceof HTMLFormElement) this.forms.detach(node);
          for (const form of node.querySelectorAll("form")) this.forms.detach(form);
        }
        if (change.type === "attributes" && change.target instanceof Element) {
          const form = change.target.closest("form");
          if (form && (this.mode === "all" || form.hasAttribute("data-refref"))) this.forms.attachTo(form, code);
          else if (form && change.attributeName === "data-refref") this.forms.detach(form);
        }
        for (const node of change.addedNodes) {
          if (!(node instanceof Element) || !node.isConnected) continue;
          this.forms.attachToAll(this.mode, code, node);
          const owner = node.closest("form");
          if (owner && owner !== node && (this.mode === "all" || owner.hasAttribute("data-refref"))) {
            this.forms.attachTo(owner, code);
          }
        }
      }
    });
    this.observer.observe(document.body, {
      childList: true, subtree: true, attributes: true,
      attributeFilter: ["data-refref", "action", "form", "formaction"],
    });
  }

  stop(): void {
    document.removeEventListener("DOMContentLoaded", this.ready);
    this.observer?.disconnect();
    this.observer = undefined;
  }
}
