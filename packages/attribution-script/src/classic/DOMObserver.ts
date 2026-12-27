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

  private reconcile(form: HTMLFormElement | null, code: string) {
    if (form && (this.mode === "all" || Element.prototype.hasAttribute.call(form, "data-refref"))) this.forms.attachTo(form, code);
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
          if (!(node instanceof Element) || Reflect.get(Node.prototype, "isConnected", node)) continue;
          if (node instanceof HTMLFormElement) this.forms.detach(node);
          for (const form of Element.prototype.querySelectorAll.call(node, "form"))
            if (form instanceof HTMLFormElement) this.forms.detach(form);
        }
        if (change.target instanceof Element && (change.type === "attributes" || change.removedNodes.length)) {
          // Restore an external control before its new owner adopts it.
          // Its former form may now need a generated field of its own.
          if (change.attributeName === "form" && change.target instanceof HTMLInputElement) {
            this.reconcile(this.forms.releaseMovedInput(change.target), code);
          }
          const form = change.target instanceof HTMLFormElement ? change.target : change.target.closest("form");
          if (form && change.attributeName === "data-refref" && this.mode !== "all" && !Element.prototype.hasAttribute.call(form, "data-refref"))
            this.forms.detach(form);
          else this.reconcile(form, code);
          if (change.target instanceof HTMLInputElement && change.target.form !== form)
            this.reconcile(change.target.form, code);
        }
        for (const node of change.addedNodes) {
          if (!(node instanceof Element) || !Reflect.get(Node.prototype, "isConnected", node)) continue;
          this.forms.attachToAll(this.mode, code, node);
          if (!(node instanceof HTMLFormElement)) this.reconcile(node.closest("form"), code);
          // A field with form= need not live inside its owner. Prefer that
          // merchant field over our generated one, including in inserted trees.
          if (node instanceof HTMLInputElement && node.hasAttribute("form")) this.reconcile(node.form, code);
          for (const control of Element.prototype.querySelectorAll.call(node, "input[form]"))
            if (control instanceof HTMLInputElement) this.reconcile(control.form, code);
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
