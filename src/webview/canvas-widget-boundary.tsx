import { Component, type ErrorInfo, type ReactNode } from "react"

export interface CanvasWidgetBoundaryProps {
  children?: ReactNode
  instanceId: string
}

export class CanvasWidgetBoundary extends Component<CanvasWidgetBoundaryProps, { failed: boolean }> {
  public state = { failed: false }

  public static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }

  public componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`Canvas widget ${this.props.instanceId} failed`, error, info.componentStack)
  }

  public render(): ReactNode {
    if (this.state.failed) {
      return <div className="moriarty-canvas-widget-failed" data-instance-id={this.props.instanceId}>Widget could not be rendered.</div>
    }
    return this.props.children
  }
}
