/**
 * refine-backed 物料白名单的**实现挂载**（feature 层，浏览器侧）。
 *
 * 放在这里而不是 src/spec/materials/ 的原因：内核不该依赖业务页面
 * （由 scripts/check-boundaries.mjs 的 R5 强制）。契约（纯数据，Node 可加载）在
 * ./refineContracts.ts；本文件只负责把 JSX 实现挂上去 —— import 即注册（幂等）。
 */
import { attachImpl } from "../../spec/catalog.ts";
import { GenericForm } from "../business/generic-form/index.tsx";
import { GenericList } from "../business/generic-list/index.tsx";
import { GenericShow } from "../business/generic-show/index.tsx";
import { resourceFormContract, resourceListContract, resourceShowContract } from "./refineContracts.ts";

attachImpl(resourceListContract.name, ({ props }) => (
  <GenericList resource={String(props.resource)} />
));

attachImpl(resourceShowContract.name, ({ props }) => (
  <GenericShow resource={String(props.resource)} id={String(props.id)} />
));

attachImpl(resourceFormContract.name, ({ props }) => (
  <GenericForm
    resource={String(props.resource)}
    mode={props.mode as "create" | "edit"}
    id={props.id === undefined ? undefined : String(props.id)}
  />
));
