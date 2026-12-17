import type { ReactElement } from "react"

import { ClockWidget } from "./widgets/clock"
import { NativeEngineDiagnosticsWidget } from "./widgets/native-engine-diagnostics"

export interface WidgetRendererProps {
  instanceId: string
  typeId: string
}

export type WidgetRenderer = (props: WidgetRendererProps) => ReactElement

/**
 * Presentation-side registry mapping widget type ids to their canvas renderers.
 * The canvas host stays agnostic about the widgets it hosts: it forwards opaque
 * type ids and renders through this map. Classic, Dashboard and Agent Bench are
 * compositions built from the same reusable widget renderers, not separate
 * canvas implementations.
 */
export const widgetRenderers: Record<string, WidgetRenderer> = {
  clock: ({ instanceId }) => <ClockWidget instanceId={instanceId} />,
  "native-engine-diagnostics": ({ instanceId }) => <NativeEngineDiagnosticsWidget instanceId={instanceId} />
}

export const widgetRendererFor = (typeId: string): WidgetRenderer | undefined => widgetRenderers[typeId]