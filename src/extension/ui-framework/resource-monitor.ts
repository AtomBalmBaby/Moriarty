import fs from "node:fs"
import path from "node:path"

import type { UiFrameworkPipelineMetrics } from "../../common/ui-framework/pipeline"
import type { SessionJournalMetrics, WidgetZeroSessionJournal } from "./session-journal"
import type { UiFrameworkPipeline } from "./pipeline"

export type UiFrameworkDiagnosticStatus = "measured" | "estimated" | "unavailable"

export interface UiFrameworkDiagnosticValue {
  label: string
  status: UiFrameworkDiagnosticStatus
  value: number | string | null
  unit?: string
}

export interface UiFrameworkResourceSnapshot {
  values: UiFrameworkDiagnosticValue[]
  pipeline: UiFrameworkPipelineMetrics
  journal: SessionJournalMetrics
  unavailable: string[]
}

export interface UiFrameworkPipelineSnapshot {
  backlogDepth: UiFrameworkDiagnosticValue
  subscriberCount: UiFrameworkDiagnosticValue
  slowSubscriberCount: UiFrameworkDiagnosticValue
  serializedPayloadBytes: UiFrameworkDiagnosticValue
  journalWriteLatencyMs: UiFrameworkDiagnosticValue
  journalQueueDepth: UiFrameworkDiagnosticValue
  unavailable: string[]
}

export interface UiFrameworkRecordingMeasurement {
  filePath: string
  fileBytes: number
  retainedEventCount: number
  capturedEventCount: number
  cumulativeEventDataBytes: number
  maxEventDataBytes: number
  toolStepEventCount: number
  toolStepCumulativeBytes: number
  maxToolHistorySteps: number
  repeatedFullToolHistoryEvents: number
  perEventPayloadSerializedBytes: number
  wholeRecordingSerializedBytes: number
  repeatedHistoryAvoided: boolean
}

export interface UiFrameworkRenderingRecommendation {
  approach: "retain-react-virtuoso" | "revise-react-virtuoso" | "discard-react-virtuoso"
  evidence: string[]
  limitations: string[]
}

export interface UiFrameworkStage10Benchmark {
  measured: {
    ordinaryEventCount: number
    ordinaryElapsedMs: number
    ordinaryThroughputPerSecond: number
    journalTenThousandEventCount: number
    journalTenThousandElapsedMs: number
    journalTenThousandThroughputPerSecond: number
    twoMegabytePayloadBytes: number
    twoMegabyteElapsedMs: number
    journalDatabaseBytes: number
    processHeapUsedBytes: number
  }
  estimated: {
    tenThousandEventCopyBytes: number
  }
  unavailable: string[]

}
export class UiFrameworkResourceMonitor {
  public constructor(
    private readonly pipeline: UiFrameworkPipeline,
    private readonly journal: WidgetZeroSessionJournal
  ) {}

  public snapshot(): UiFrameworkResourceSnapshot {
    const pipeline = this.pipeline.metrics()
    const journal = this.journal.metrics()
    const processHeapUsedBytes = process.memoryUsage().heapUsed
    const unavailable = [
      "DOM node count",
      "browser heap",
      "layout/long-task count",
      "real webview frame latency",
      "token-to-frame latency",
      "scroll geometry"
    ]
    return {
      values: [
        { label: "pipeline backlog", status: "measured", value: pipeline.queueDepth, unit: "events" },
        { label: "journal queue", status: "measured", value: journal.queueDepth, unit: "events" },
        { label: "journal size", status: "measured", value: journal.databaseBytes, unit: "bytes" },
        { label: "journal event count", status: "measured", value: journal.eventCount, unit: "events" },
        { label: "journal write latency", status: "measured", value: journal.writeLatencyLastMs, unit: "ms" },
        { label: "subscriber lag", status: "measured", value: pipeline.slowSubscriberCount, unit: "subscribers" },
        { label: "process heap", status: "measured", value: processHeapUsedBytes, unit: "bytes" },
        { label: "estimated publisher copy", status: "estimated", value: pipeline.estimatedPublisherCopyBytes, unit: "bytes" },
        { label: "DOM node count", status: "unavailable", value: null },
        { label: "browser frame latency", status: "unavailable", value: null }
      ],
      pipeline,
      journal,
      unavailable
    }
  }

  public pipelineSnapshot(): UiFrameworkPipelineSnapshot {
    const pipeline = this.pipeline.metrics()
    const journal = this.journal.metrics()
    return {
      backlogDepth: { label: "backlog", status: "measured", value: pipeline.queueDepth, unit: "events" },
      subscriberCount: { label: "subscribers", status: "measured", value: pipeline.subscriberCount, unit: "widgets" },
      slowSubscriberCount: { label: "slow subscribers", status: "measured", value: pipeline.slowSubscriberCount, unit: "subscribers" },
      serializedPayloadBytes: { label: "serialized pipeline payload", status: "measured", value: pipeline.serializedPayloadBytes, unit: "bytes" },
      journalWriteLatencyMs: { label: "journal write latency", status: "measured", value: journal.writeLatencyLastMs, unit: "ms" },
      journalQueueDepth: { label: "journal queue", status: "measured", value: journal.queueDepth, unit: "events" },
      unavailable: ["subscriber wall-clock delivery latency", "real webview frame latency"]
    }
  }

  public measureRecording(filePath: string): UiFrameworkRecordingMeasurement {
    const resolved = path.resolve(filePath)
    const fileBytes = fs.statSync(resolved).size
    const recording = JSON.parse(fs.readFileSync(resolved, "utf8")) as {
      retention?: { capturedEventCount?: number }
      events?: Array<{ data?: unknown; type?: string }>
    }
    const events = Array.isArray(recording.events) ? recording.events : []
    let cumulativeEventDataBytes = 0
    let maxEventDataBytes = 0
    let toolStepEventCount = 0
    let toolStepCumulativeBytes = 0
    let maxToolHistorySteps = 0
    let repeatedFullToolHistoryEvents = 0
    let perEventPayloadSerializedBytes = 0

    for (const event of events) {
      const data = event.data ?? null
      const dataBytes = Buffer.byteLength(JSON.stringify(data), "utf8")
      cumulativeEventDataBytes += dataBytes
      maxEventDataBytes = Math.max(maxEventDataBytes, dataBytes)
      perEventPayloadSerializedBytes += Buffer.byteLength(JSON.stringify({ data }), "utf8")
      // Recordings retained from the previous identity carry the legacy channel
      // name; both names are measured so historical artifacts stay analysable
      // without rewriting them. Live emission uses the current name only.
      if ((event.type === "moriarty-tool-steps" || event.type === "twinny-tool-steps") && Array.isArray(data)) {
        toolStepEventCount++
        toolStepCumulativeBytes += dataBytes
        maxToolHistorySteps = Math.max(maxToolHistorySteps, data.length)
        if (data.length >= 64) repeatedFullToolHistoryEvents++
      }
    }

    return {
      filePath: resolved,
      fileBytes,
      retainedEventCount: events.length,
      capturedEventCount: recording.retention?.capturedEventCount ?? events.length,
      cumulativeEventDataBytes,
      maxEventDataBytes,
      toolStepEventCount,
      toolStepCumulativeBytes,
      maxToolHistorySteps,
      repeatedFullToolHistoryEvents,
      perEventPayloadSerializedBytes,
      wholeRecordingSerializedBytes: Buffer.byteLength(JSON.stringify(recording), "utf8"),
      repeatedHistoryAvoided: perEventPayloadSerializedBytes < Buffer.byteLength(JSON.stringify(recording), "utf8")
    }
  }

  public benchmark(): UiFrameworkStage10Benchmark {
    const ordinary = this.pipeline.benchmark(10_000, 128)
    const journalBenchmark = this.journal.benchmark(10_000, 128)
    const twoMegabytePayloadBytes = 2 * 1024 * 1024
    const payloadStarted = performance.now()
    this.pipeline.publish({
      source: "synthetic",
      category: "benchmark.payload.2mb",
      role: "fragment",
      lifecycle: "updated",
      payload: { data: "x".repeat(twoMegabytePayloadBytes) }
    })
    const twoMegabyteElapsedMs = performance.now() - payloadStarted
    this.journal.flush()
    const journal = this.journal.metrics()
    const processHeapUsedBytes = process.memoryUsage().heapUsed

    return {
      measured: {
        ordinaryEventCount: ordinary.measured.eventCount,
        ordinaryElapsedMs: ordinary.measured.elapsedMs,
        ordinaryThroughputPerSecond: ordinary.measured.producerThroughputPerSecond,
        journalTenThousandEventCount: journalBenchmark.eventCount,
        journalTenThousandElapsedMs: journalBenchmark.elapsedMs,
        journalTenThousandThroughputPerSecond: journalBenchmark.throughputPerSecond,
        twoMegabytePayloadBytes,
        twoMegabyteElapsedMs,
        journalDatabaseBytes: journal.databaseBytes,
        processHeapUsedBytes
      },
      estimated: {
        tenThousandEventCopyBytes: ordinary.estimates.copyBytes
      },
      unavailable: [
        "DOM node count",
        "browser heap",
        "layout/long-task count",
        "real webview frame latency",
        "token-to-frame latency",
        "subscriber wall-clock delivery latency",
        "scroll geometry"
      ]
    }
  }

  public recommendation(): UiFrameworkRenderingRecommendation {
    return {
      approach: "retain-react-virtuoso",
      evidence: [
        "React Virtuoso is already the production transcript authority and is the existing dependency",
        "The pipeline and journal operate on individual envelopes instead of retransmitting one full recording",
        "The Stage 10 10,000-event and 2 MB payload probes are measured separately from browser geometry",
        "Ordinary DOM and a new virtualizer have no measured defect that authorizes dependency replacement"
      ],
      limitations: [
        "Real browser/webview frame, DOM, heap, long-task, layout and token-to-frame measurements are not available in the Node benchmark",
        "Recommendation is provisional until browser geometry evidence is captured"
      ]
    }
  }
}
