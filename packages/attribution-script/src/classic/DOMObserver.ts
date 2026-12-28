import type { FormManager } from "./FormManager.js";
import type { AutoAttachMode } from "./types.js";

export function observeForms(
  forms: FormManager,
  mode: Exclude<AutoAttachMode, "false">,
  getCode: () => string | undefined,
) {
  function reconcile(form: HTMLFormElement | null, code: string) {
    if (form && (mode === "all" || Element.prototype.hasAttribute.call(form, "data-refref")))
      forms.attachTo(form, code);
  }

  function removed(node: Element, code: string) {
    if (node instanceof HTMLFormElement) forms.detach(node);
    else if (node instanceof HTMLInputElement && node.hasAttribute("form")) {
      const owner = forms.releaseMovedInput(node);
      if (owner && Reflect.get(Node.prototype, "isConnected", owner)) reconcile(owner, code);
    }
  }

  const observer = new MutationObserver((changes) => {
    const code = getCode();
    if (!code) return;
    for (const { target, type, attributeName, removedNodes, addedNodes } of changes) {
      for (const node of removedNodes) {
        if (!(node instanceof Element) || Reflect.get(Node.prototype, "isConnected", node)) continue;
        removed(node, code);
        for (const child of Element.prototype.querySelectorAll.call(node, "form,input[form]"))
          removed(child, code);
      }
      if (target instanceof Element && (type === "attributes" || removedNodes.length)) {
        // Restore an external control before its new owner adopts it.
        // Its former form may now need a generated field of its own.
        if (attributeName === "form" && target instanceof HTMLInputElement)
          reconcile(forms.releaseMovedInput(target), code);
        const form = target instanceof HTMLFormElement ? target : target.closest("form");
        if (form && attributeName === "data-refref" && mode !== "all" && !Element.prototype.hasAttribute.call(form, "data-refref"))
          forms.detach(form);
        else reconcile(form, code);
        if (target instanceof HTMLInputElement && target.form !== form) reconcile(target.form, code);
      }
      for (const node of addedNodes) {
        if (!(node instanceof Element) || !Reflect.get(Node.prototype, "isConnected", node)) continue;
        forms.attachToAll(mode, code, node);
        if (!(node instanceof HTMLFormElement)) reconcile(node.closest("form"), code);
        // A field with form= need not live inside its owner. Prefer that
        // merchant field over our generated one, including in inserted trees.
        if (node instanceof HTMLInputElement && node.hasAttribute("form")) reconcile(node.form, code);
        for (const control of Element.prototype.querySelectorAll.call(node, "input[form]"))
          if (control instanceof HTMLInputElement) reconcile(control.form, code);
      }
    }
  });
  // The parser gate belongs to the entry point. The document outlives a
  // replaced body, so one subscription sees both the old and new forms.
  observer.observe(document, {
    childList: true, subtree: true, attributes: true,
    attributeFilter: ["data-refref", "action", "form", "formaction"],
  });
  return observer;
}
