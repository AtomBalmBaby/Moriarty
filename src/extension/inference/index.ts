export {
  collectMessages,
  InferenceError,
  type InferenceErrorKind, type ErrorSource,
  isAbortError,
  isCancelled,
  isInferenceError,
  isRepetition,
  isRetryableProviderFailure,
  isStrataEngineStoppedError,
  isStrataIllegalMemoryError,
  isStrataRecoveryError,
  toInferenceError,
  unsupportedCapability
} from "./errors"
export type {
  InferencePhase,
  InferenceProgressIdentity,
  InferenceProgressSnapshot,
  InferencePromptProgressSample
} from "./progress"
export {
  effectivePrefillProgress,
  inferenceProgressSignature,
  InferenceProgressTracker
} from "./progress"
export {
  guard,
  hostedAdapter,
  httpAdapter,
  type InferenceAdapter,
  ProviderRegistry,
  providerRegistry,
  remoteAdapter,
  resolveAgentInferenceProvider,
  resolveInferenceProvider
} from "./registry"
export {
  DEFAULT_REPETITION_CONFIG,
  IncrementalRepetitionDetector,
  type RepetitionChannel,
  type RepetitionConfig,
  repetitionConfigFrom, repetitionDiagnostic,
  RepetitionDetected,
  RepetitionRecoverySuspended,
  type RepetitionDetection, type RepetitionDiagnostic, type RepetitionDiagnosticId,
  type RepetitionQuarantine,
  type RepetitionReport,
} from "./repetition"
export { leavesMachine, type SecretShieldMode, shieldClient, shouldShield } from "./shield"
export type { ChatReply } from "./stream"
export { abortable, readReply, readText } from "./stream"
export type {
  InferenceEventLevel,
  InferenceOperationKind,
  InferenceTraceContext
} from "./trace"
export {
  activeInferenceRequestSnapshot,
  cancelInferenceOperation,
  createInferenceAttemptId,
  createInferenceTrace,
  defaultInferenceEventLevel,
  finishInferenceOperation,
  inferenceEvent,
  startInferenceAttempt,
  startInferenceRequest
} from "./trace"
export type {
  ChatChunk,
  ChatFinishReason,
  ChatMessage,
  ChatRequest,
  ChatToolCall,
  ChatToolDefinition,
  EmbeddingRequest,
  EmbeddingResponse,
  FimChunk,
  FimRequest,
  FimStructuredContext,
  InferenceCapability,
  InferenceClient,
  InferenceModel,
  InferenceOptions,
  InferenceProvider,
  InferenceStream,
  InferenceUsage
} from "./types"
export { INFERENCE_CAPABILITIES } from "./types"
