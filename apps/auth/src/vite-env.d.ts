/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_CORE_URL?: string;
  readonly VITE_APP_URL?: string;
  readonly VITE_REFREF_SOURCE_OFFER?: string;
  readonly VITE_TRUSTED_ORIGINS?: string;
  readonly VITE_ENABLE_PASSWORD_AUTH?: string;
  readonly VITE_ENABLE_MAGIC_LINK_AUTH?: string;
  readonly VITE_DISABLE_SIGN_UP?: string;
  readonly VITE_ENABLED_SOCIAL_AUTH?: string;
}
