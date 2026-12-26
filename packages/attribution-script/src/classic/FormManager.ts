import { FIELD } from "./constants.js";
import type { AutoAttachMode } from "./types.js";

type Attachment = {
  input: HTMLInputElement;
  original: string | undefined; // undefined only for a field created here
  written: string | undefined;
};

export class FormManager {
  private readonly attached = new Map<HTMLFormElement, Attachment>();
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
    if (form.ownerDocument !== document || !this.permits(form.getAttribute("action"))) return false;
    // Include external submitters (form=...) and image inputs absent from form.elements.
    for (const control of document.querySelectorAll<HTMLButtonElement | HTMLInputElement>("button[formaction],input[formaction]")) {
      if (control.form === form && !this.permits(control.getAttribute("formaction"))) return false;
    }
    return true;
  }

  // Recheck synchronously: action can change before the observer runs, and
  // form.submit() skips the submit event but still constructs form data.
  private checkDestination = (event: Event) => {
    const form = event.currentTarget as HTMLFormElement;
    const field = this.attached.get(form);
    if ((!field?.written || this.getCode()) && this.safe(form)) return;
    if (field && event.type === "formdata") {
      const data = (event as FormDataEvent).formData;
      if (field.original === undefined) data.delete(FIELD);
      else data.set(FIELD, field.original);
    }
    this.detach(form);
  };

  attachToAll(mode: AutoAttachMode, code: string | undefined, root: ParentNode = document): void {
    if (mode === "false") return;
    const selector = mode === "all" ? "form" : "form[data-refref]";
    if (root instanceof HTMLFormElement && root.matches(selector)) this.attachTo(root, code);
    for (const form of root.querySelectorAll<HTMLFormElement>(selector)) this.attachTo(form, code);
  }

  attachTo(form: HTMLFormElement, code: string | undefined): void {
    if (!(form instanceof HTMLFormElement)) return;
    if (!this.safe(form)) {
      this.detach(form);
      return;
    }
    let field = this.attached.get(form);
    // A parser or framework may add its own input after we attached ours.
    let existing: HTMLInputElement | undefined;
    for (const control of form.elements) {
      if (control instanceof HTMLInputElement && control.name === FIELD && control !== field?.input) {
        existing = control;
        break;
      }
    }
    if (field && (field.input.form !== form || field.input.name !== FIELD || (existing && field.original === undefined))) {
      this.detach(form);
      field = undefined;
    }
    if (!field) {
      const input = existing ?? document.createElement("input");
      if (!existing) {
        input.type = "hidden";
        input.name = FIELD;
        form.append(input);
      }
      field = { input, original: existing?.value, written: undefined };
      this.attached.set(form, field);
      form.addEventListener("submit", this.checkDestination, true);
      form.addEventListener("formdata", this.checkDestination);
    }
    if (code) {
      field.input.value = code;
      field.written = code;
    }
  }

  detach(form: HTMLFormElement): void {
    const field = this.attached.get(form);
    if (!field) return;
    this.attached.delete(form);
    form.removeEventListener("submit", this.checkDestination, true);
    form.removeEventListener("formdata", this.checkDestination);
    if (field.original === undefined) field.input.remove();
    else if (field.input.value === field.written) field.input.value = field.original;
  }

  updateCode(code: string): void {
    // Includes explicitly attached fields, even in false mode.
    for (const [form, field] of this.attached) {
      if (!this.safe(form)) this.detach(form);
      else {
        field.input.value = code;
        field.written = code;
      }
    }
  }

  clear(): void {
    for (const form of this.attached.keys()) this.detach(form);
  }
}
