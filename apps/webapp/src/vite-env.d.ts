/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_CORE_URL?: string;
  readonly VITE_API_URL?: string;
  readonly VITE_AUTH_APP_URL?: string;
  readonly VITE_REFER_URL?: string;
  readonly VITE_ASSETS_URL?: string;
  readonly VITE_PARTNER_ORIGIN?: string;
  readonly VITE_REFREF_LOCAL_DIAGNOSTICS?: string;
  readonly VITE_REFREF_SOURCE_OFFER?: string;
  readonly VITE_CONSOLE_INVITE_ENABLED?: string;
  readonly VITE_DOCS_ORIGIN?: string;
  readonly VITE_COMMUNITY_URL?: string;
  readonly VITE_ENABLE_PASSWORD_AUTH?: string;
  readonly VITE_ENABLE_MAGIC_LINK_AUTH?: string;
  readonly VITE_DISABLE_SIGN_UP?: string;
  readonly VITE_ENABLED_SOCIAL_AUTH?: string;
}
