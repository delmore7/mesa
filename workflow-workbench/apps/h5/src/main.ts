import { createApp } from "vue";
import "@workflow/form-runtime/style.css";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/form-mobile.css";
import App from "./App.vue";
import { router } from "./router.ts";

createApp(App).use(router).mount("#app");

if (import.meta.env.PROD && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("/sw.js").catch(() => undefined);
  });
}
