import { createRouter, createWebHistory } from "vue-router";
import AdminView from "../views/AdminView.vue";
import DefinitionsView from "../views/DefinitionsView.vue";
import InstanceDetailView from "../views/InstanceDetailView.vue";
import SettingsView from "../views/SettingsView.vue";
import StartInstanceView from "../views/StartInstanceView.vue";
import WorkbenchView from "../views/WorkbenchView.vue";

const validBuckets = new Set(["todo", "initiated", "cc", "done"]);

export const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  scrollBehavior(_to, _from, savedPosition) {
    return savedPosition ?? { top: 0 };
  },
  routes: [
    { path: "/", redirect: "/workbench/todo" },
    {
      path: "/workbench/:bucket?",
      name: "workbench",
      component: WorkbenchView,
      meta: { title: "工作台" },
    },
    {
      path: "/instances/:id",
      name: "instance",
      component: InstanceDetailView,
      meta: { title: "审批详情" },
    },
    {
      path: "/definitions",
      name: "definitions",
      component: DefinitionsView,
      meta: { title: "发起流程" },
    },
    {
      path: "/definitions/:key/start",
      name: "start",
      component: StartInstanceView,
      meta: { title: "填写申请" },
    },
    {
      path: "/admin",
      name: "admin",
      component: AdminView,
      meta: { title: "管理控制台" },
    },
    {
      path: "/settings",
      name: "settings",
      component: SettingsView,
      meta: { title: "设置" },
    },
    { path: "/:pathMatch(.*)*", redirect: "/workbench/todo" },
  ],
});

router.beforeEach((to) => {
  if (to.name === "workbench") {
    const bucket = String(to.params.bucket ?? "todo");
    if (!validBuckets.has(bucket)) {
      return { name: "workbench", params: { bucket: "todo" }, replace: true };
    }
  }
  return true;
});

router.afterEach((to) => {
  const title = (to.meta.title as string | undefined) ?? "工作台";
  document.title = `${title} · Workflow Workbench`;
});
