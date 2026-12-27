import type { WidgetConfigPatch, WidgetConfigType } from "@refref/types";

export interface InitParams {
  /** The backend JWT names the Program, Project and participant. */
  token: string;
  /** Called once on 401 to obtain a replacement Widget JWT. */
  getToken?: () => Promise<string>;
  demo?: boolean;
  apiUrl?: string;
  /** Render an inline card here instead of a floating launcher. */
  mount?: string | HTMLElement;
}

export interface RefRef {
  init: (params: InitParams) => Promise<void>;
  open: () => void;
  close: () => void;
  toggle: () => void;
  readonly isOpen: boolean;
  setConfig: (config: WidgetConfigPatch) => void;
  getConfig: () => WidgetConfigType;
}

export type RefRefCommand = [keyof RefRef, ...unknown[]];
export type RefRefClient = RefRef & { push: (command: RefRefCommand) => void };
