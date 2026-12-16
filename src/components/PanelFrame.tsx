import React from "react";
import { Panel } from "../ui/primitives/Panel.js";

/** Keep navigation reachable when a manager's content exceeds the viewport. */
export function PanelFrame({ width, height, children, footer, actions }: {
  width: number; height: number; children: React.ReactNode; footer: React.ReactNode; actions?: React.ReactNode;
}) {
  return <Panel width={width} height={height} footer={footer} actions={actions}>{children}</Panel>;
}
