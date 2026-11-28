import { createRouter, createWebHistory } from "vue-router";
import DefinitionsView from "./views/DefinitionsView.vue";
import HomeView from "./views/HomeView.vue";
import InstanceView from "./views/InstanceView.vue";
import MeView from "./views/MeView.vue";
import StartView from "./views/StartView.vue";

const validBuckets = new Set(["todo", "initiated", "cc", "done"]);

export const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  scrollBehavior(_to, _from, savedPosition) {
    return savedPosition ?? { top: 0 };
  },
  routes: [
    { path: "/", redirect: "/home/todo" },
    {
      path: "/home/:bucket?",
      name: "home",
      component: HomeView,
      meta: { title: "工作台" },
    },
    {
      path: "/instances/:id",
      name: "instance",
      component: InstanceView,
      meta: { title: "审批详情", tabbar: false },
    },
    {
      path: "/definitions",
      name: "definitions",
      component: DefinitionsView,
      meta: { title: "发起流程" },
    },
    {
      path: "/start/:key",
      name: "start",
      component: StartView,
      meta: { title: "填写申请", tabbar: false },
    },
    {
      path: "/me",
      name: "me",
      component: MeView,
      meta: { title: "我的" },
    },
    { path: "/:pathMatch(.*)*", redirect: "/home/todo" },
  ],
});

router.beforeEach((to) => {
  if (to.name === "home") {
    const bucket = String(to.params.bucket ?? "todo");
    if (!validBuckets.has(bucket)) {
      return { name: "home", params: { bucket: "todo" }, replace: true };
    }
  }
  return true;
});

router.afterEach((to) => {
  const title = (to.meta.title as string | undefined) ?? "工作台";
  document.title = `${title} · Workflow`;
});
