import type { LegacyWidgetConfig } from "@refref/types";

export interface LegacyInit {
  productId: string;
  participantId: string;
  token?: string;
  apiUrl?: string;
  /** Accepted by installed clients; neither option selects a program. */
  programId?: string;
  demo?: boolean;
}

export type RefRefCommand =
  | ["init", LegacyInit]
  | ["setConfig", Partial<LegacyWidgetConfig>]
  | ["open" | "close" | "toggle" | "getConfig"];

export interface RefRefClient {
  init(params: LegacyInit): Promise<void>;
  open(): void;
  close(): void;
  toggle(): void;
  readonly isOpen: boolean;
  setConfig(config: Partial<LegacyWidgetConfig>): void;
  getConfig(): LegacyWidgetConfig;
  push(command: ["init", LegacyInit]): Promise<void>;
  push(command: ["getConfig"]): LegacyWidgetConfig;
  push(command: RefRefCommand): void;
}
