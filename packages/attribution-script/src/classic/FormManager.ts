import { FIELD } from "./constants.js";
import type { AutoAttachMode } from "./types.js";

const submissionEvents = ["submit", "formdata"];

type Attachment = {
  root: Node;
  input: HTMLInputElement;
  original: string | undefined; // undefined only for a field created here
  written: string | undefined;
};

export class FormManager {
  private readonly attached = new Map<HTMLFormElement, Attachment>();
  private readonly roots = new Map<Node, number>();
  private readonly allowedOrigin: string | undefined;
  private readonly getCode: () => string | undefined;

  constructor(getCode: () => string | undefined, allowedOrigin?: string) {
    this.allowedOrigin = allowedOrigin;
    this.getCode = getCode;
  }

  private permits(action: string | null): boolean {
    let url: URL;
    try {
      url = new URL(action || document.URL, document.baseURI);
    } catch {
      return false;
    }
    if (url.username || url.password) return false;
    return (
      ((url.protocol === "https:" || url.protocol === "http:") && url.origin === window.location.origin) ||
      (url.protocol === "https:" && url.origin === this.allowedOrigin)
    );
  }

  private safe(form: HTMLFormElement): boolean {
    // A control's name can shadow even inherited properties of HTMLFormElement.
    if (Reflect.get(Node.prototype, "ownerDocument", form) !== document ||
      !this.permits(Element.prototype.getAttribute.call(form, "action"))) return false;
    // Include external submitters (form=...) and image inputs absent from form.elements.
    const root = Node.prototype.getRootNode.call(form) as ParentNode;
    for (const control of root.querySelectorAll<HTMLButtonElement | HTMLInputElement>("button[formaction],input[formaction]")) {
      if (control.form === form && !this.permits(control.getAttribute("formaction"))) return false;
    }
    return true;
  }

  // Guard the form across shadow boundary moves and its root for form= reassignment.
  // Direct submit() skips submit but still fires formdata.
  private checkDestination = (event: Event) => {
    const recipient = event.target;
    if (!(recipient instanceof HTMLFormElement)) return;
    for (const [owner, field] of this.attached) {
      if (field.input.form !== recipient) continue;
      if (owner === recipient && (!field.written || this.getCode()) && this.safe(recipient)) continue;
      if (event.type === "formdata") {
        const data = (event as FormDataEvent).formData;
        if (field.original === undefined) data.delete(field.input.name);
        else data.set(field.input.name, field.original);
      }
      this.detach(owner);
    }
  };

  attachToAll(mode: AutoAttachMode, code: string | undefined, root: ParentNode = document): void {
    if (mode === "false") return;
    const selector = mode === "all" ? "form" : "form[data-refref]";
    if (root instanceof HTMLFormElement && Element.prototype.matches.call(root, selector)) this.attachTo(root, code);
    const forms = root instanceof HTMLFormElement ? Element.prototype.querySelectorAll.call(root, selector) : root.querySelectorAll(selector);
    for (const form of forms) if (form instanceof HTMLFormElement) this.attachTo(form, code);
  }

  attachTo(form: HTMLFormElement, code: string | undefined): void {
    if (!(form instanceof HTMLFormElement)) return;
    if (!this.safe(form)) {
      this.detach(form);
      return;
    }
    let field = this.attached.get(form);
    // A manually attached, detached form can be inserted and submitted in
    // the same turn. Guard its document even before the observer sees it.
    const tree = Node.prototype.getRootNode.call(form);
    const root = tree.nodeType === Node.DOCUMENT_FRAGMENT_NODE && "host" in tree ? tree : document;
    if (field && (field.root !== root || field.input.form !== form || field.input.name !== FIELD)) {
      this.detach(form);
      field = undefined;
    }
    // A parser or framework may add its own input after we attached ours.
    let existing: HTMLInputElement | undefined;
    const controls: HTMLFormControlsCollection = Reflect.get(HTMLFormElement.prototype, "elements", form);
    for (const control of controls) {
      if (control instanceof HTMLInputElement && control.name === FIELD && control !== field?.input) {
        existing = control;
        break;
      }
    }
    if (field && existing && field.original === undefined) {
      this.detach(form);
      field = undefined;
    }
    if (!field) {
      const input = existing ?? document.createElement("input");
      if (!existing) {
        input.type = "hidden";
        input.name = FIELD;
        Element.prototype.append.call(form, input);
      }
      field = { root, input, original: existing?.value, written: undefined };
      this.attached.set(form, field);
      const count = this.roots.get(root) ?? 0;
      for (const type of submissionEvents) {
        HTMLFormElement.prototype.addEventListener.call(form, type, this.checkDestination, true);
        if (!count) root.addEventListener(type, this.checkDestination, true);
      }
      this.roots.set(root, count + 1);
    }
    if (code) {
      field.input.value = code;
      field.written = code;
    }
  }

  releaseMovedInput(input: HTMLInputElement): HTMLFormElement | null {
    for (const [owner, field] of this.attached) {
      if (field.input === input && input.form !== owner) {
        this.detach(owner);
        return owner;
      }
    }
    return null;
  }

  detach(form: HTMLFormElement): void {
    const field = this.attached.get(form);
    if (!field) return;
    this.attached.delete(form);
    const { root } = field;
    const count = this.roots.get(root)! - 1;
    if (count) this.roots.set(root, count);
    else this.roots.delete(root);
    for (const type of submissionEvents) {
      HTMLFormElement.prototype.removeEventListener.call(form, type, this.checkDestination, true);
      if (!count) root.removeEventListener(type, this.checkDestination, true);
    }
    if (field.original === undefined) field.input.remove();
    else if (field.input.value === field.written) field.input.value = field.original;
  }

  updateCode(code: string | undefined): void {
    for (const [form, field] of this.attached) {
      if (field.input.form !== form) this.detach(form);
      // A framework or the parser may have replaced or renamed the control.
      else if (code !== undefined) this.attachTo(form, code);
      else if (field.input.name !== FIELD || !this.safe(form)) this.detach(form);
      else if (field.input.value === field.written) {
        field.input.value = field.original ?? "";
        field.written = undefined;
      }
    }
  }

  clear(): void {
    for (const form of this.attached.keys()) this.detach(form);
  }
}
