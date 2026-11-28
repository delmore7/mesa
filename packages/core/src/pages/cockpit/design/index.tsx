/** 页面设计器入口（ cockpit `#/design/<pageId>`）。 */
import type { ReactElement } from "react";

import type { CockpitSnapshot } from "../../../cockpit/types.ts";
import { Designer } from "./Designer.tsx";

export function DesignPage({ pageId, snapshot }: { pageId: string; snapshot: CockpitSnapshot }): ReactElement {
  return <Designer pageId={pageId} snapshot={snapshot} />;
}
