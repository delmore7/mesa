/// <reference types="vite/client" />

import "vue-router";

declare module "vue-router" {
  interface RouteMeta {
    title?: string;
  }
}

interface ImportMetaEnv {
  readonly VITE_API_BASE?: string;
  readonly VITE_USE_MOCK?: string;
  readonly VITE_H5_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
