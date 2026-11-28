/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_PG_URL?: string;
  readonly VITE_PG_PROXY_TARGET?: string;
  readonly VITE_PG_SCHEMAS?: string;
  readonly VITE_PG_DEFAULT_SCHEMA?: string;
  readonly VITE_PG_ALLOW_WRITE?: string;
  readonly VITE_PG_TOKEN?: string;
  readonly VITE_PG_MAX_ROWS?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
