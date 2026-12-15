/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_NETWORK?: string;
  readonly VITE_BLOCKFROST_PROJECT_ID?: string;
  readonly VITE_SETTINGS_SEED_TXHASH?: string;
  readonly VITE_SETTINGS_SEED_INDEX?: string;
  readonly VITE_SETTINGS_AUTH_KEY_HASH?: string;
  readonly VITE_SETTINGS_APPLY_DELAY?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
