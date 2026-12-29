# Week52 — Assignment 5: Remote Capability Execution Reliability

## Baseline

Branch `week52`. Assignment 4 accepted at `bfb8f6cd`; the working baseline is `35bbde89`.

Moriarty's capability bridge is the permanent distributed execution subsystem that lets a
participant operate on workspaces hosted on other machines. This assignment corrects the
three remaining bridge defects identified during Assignment 2.

## D7 — Registration failure reporting

**Defect.** A capability registration carried no correlation identity, so a peer's rejection
arrived as a response for an identity nobody had claimed and was counted as an unrecognized
response. The actual failure was discarded, the client's connection state was the only
observable fact, and the participant's own declared inventory was reported as available
regardless of whether the peer accepted it.

**Repair.**

- `NativeProtocolClient.announceCapabilities()` allocates a correlation identity for the
  registration and records the announcement, so a response is correlated to the announcement
  that produced it (`src/native-protocol/client.ts`).
- `CapabilityRegistrationState` distinguishes `not-announced`, `announced`, `accepted`,
  `rejected` and `unconfirmed`. Connection establishment and capability registration are
  reported as distinct facts: an established connection says nothing about whether the peer
  accepted the declared inventory.
- A rejection reports the peer's actual `ProtocolFailure`, its code and message, and is
  counted in `rejectedRegistrationCount` rather than `unrecognizedResponseCount`.
- An announcement with no reported outcome stays `unconfirmed` when the connection is lost or
  the client is disposed. Nothing is invented about acceptance.
- A registration without declarations is refused locally with its own reason and is never
  transmitted.
- `NativeProtocolStatus` reports `registrationState`, `registrationFailure`,
  `registeredCapabilityCount` (zero unless the peer reported acceptance) and
  `rejectedRegistrationCount`. `NativeEngineDiagnosticHost` observes the `registration` event,
  logs the reported cause, and reports `bridgedCapabilityCount` as zero while a registration
  is rejected, so rejected capabilities are never presented as available. The operational view
  carries `capabilityRegistration` and `remoteExecutionAuthorization`.

`CapabilityRegistry.registrationMessage()` accepts an optional correlation identity; absence
stays absence.

## D8 — Remote execution authorization

**Defect.** Engine-originated Bash invocations were originally unconditionally authorized:
the chat-independent binding built an `AuthorizationSnapshot` with mode `"allow"` and a ticket
invented per invocation. Assignment 3 replaced that with a blanket refusal of every
engine-originated Bash invocation, which refused even an invocation the operator had
explicitly authorized.

**Repair.** `src/extension/native-engine/execution-authorization.ts` introduces
`RemoteExecutionAuthorizationStore`:

- The policy is explicitly configured and persistent: `moriarty.nativeEngine.remoteExecutionAuthorization`,
  resolved as `"refuse"` (default) or `"allow"` through the single native-engine configuration
  authority in `src/common/native-engine-settings.ts`. An unrecognized value is reported as the
  default rather than coerced into an authorization that was never configured.
- The grant the configured policy produces is recorded through the established memento pattern
  under `moriartyRemoteExecutionAuthorization` with its own identity and recording time. The
  execution ticket **is** that recorded grant identity, so it is traceable to an actual
  authorization decision. No ticket is fabricated per invocation, and a persisted value that is
  not an actual grant is reported as absent rather than treated as one.
- The bridge gate refuses an unauthorized invocation **before** dispatch with an `UNAUTHORIZED`
  failure whose message names the configured policy and states that nothing was executed.
- Capability availability stays distinct from execution authorization: the Bash namespace is
  declared and answerable through the universal contract whether or not its execution is
  authorized, and the policy governs execution alone. Authorization is never weakened to
  accommodate a protocol limitation.
- The chat-independent Bash binding consumes the recorded grant as its snapshot; when no grant
  exists the absence is reported rather than filled.
- Nothing depends on an active legacy chat session: the scope names the connected participant,
  never a conversation, and the legacy chat path binds its own authorization and is unaffected.

`engineOriginAuthorizationGate` and `REFUSED_ENGINE_ORIGIN_NAMESPACES` are removed; the gate is
now supplied by the configured store.

## D9 — Cancellation propagation

**Defect.** Protocol cancellation marked the invocation as cancelled and answered it with a
synthetic `CANCELLED` result, without propagating anything into the underlying execution and
without knowing whether the execution had stopped.

**Repair.**

- `InvocationRequest` carries an optional `InvocationCancellation` (`src/native-protocol/capabilities.ts`):
  an `AbortSignal` plus whether cancellation was already requested.
- Each served invocation is claimed with its own `AbortController`
  (`NativeProtocolClient.serving`), so a cancellation reaches only the invocation it was
  requested for and no other.
- `handleCancel` aborts that invocation's own controller and sends **no** response: a
  cancellation request does not establish that the execution stopped, so the execution's own
  outcome settles it.
- The dispatch opportunity yields once, so a cancellation that arrived with the request in the
  same read batch is honoured **before** dispatch: nothing runs, and the settlement states
  `executed: false` (`cancelledBeforeDispatchCount`).
- The bridge carries the cancellation into the registry's invocation context
  (`MoriartyInvocationContext`), and the Bash handler passes it to the managed execution engine
  as `ExecutionRequest.signal` — the existing cancellation mechanism, where an execution
  cancelled before dispatch is recorded as cancelled with no exit code and one cancelled in
  flight is cancelled by the engine itself.
- The settlement reports the outcome the execution actually produced. `cancelledAfterDispatch`
  is not claimed; `cancelledServedCount`, `cancelledBeforeDispatchCount` and
  `cancelledSettledCount` account what was actually requested and observed.
- A cancellation for an identity already settled is not answerable: the identity is retired, no
  second settlement is sent, and the request is counted.

`MoriartyMethodHandler` accepts an optional second context argument, so every existing handler
that declares only its arguments remains assignable and unchanged, and the legacy chat path —
which invokes the hierarchy directly with no context and no gate — behaves exactly as before.

## Verification

`src/test/standalone/native-capability-bridge-reliability.standalone.ts` — 12 focused wire-level
regression checks over real TCP. Cancellation checks run between two production
`NativeProtocolClient` instances joined by a byte relay, so the serving side is the production
participant code rather than a re-implementation of it. Registration checks run against a peer
that answers a registration with the outcome the native implementation reports.

| Check | Covers |
| --- | --- |
| accepted registration observed and correlated | D7 |
| rejected registration reports its actual reason | D7 |
| empty inventory is not announced as a registration | D7 |
| authorized execution runs under a recorded ticket | D8 |
| unauthorized execution refused before execution | D8 |
| policy read as configured, never weakened | D8 |
| cancellation honoured before dispatch | D9 |
| cancellation during execution, truthful settlement | D9 |
| cancellation targets only the intended invocation | D9 |
| cancellation of an already settled invocation | D9 |
| correlation and terminal settlement | D9 |
| existing legacy execution unaffected | legacy preservation |

Results, actual exit codes and counts:

- `native-capability-bridge-reliability.standalone.ts`: **12/12 passed, exit 0**, 15.859 s.
- `native-capability-bridge-wire.standalone.ts`: **7/7 passed, exit 0**, 16.337 s
  (Assignments 1–4 preserved; the Assignment 3 gate check is restated against the configured
  policy).
- `native-protocol.standalone.ts`: **9/9 passed, exit 0**, 16.942 s.
- `workspace-registration.standalone.ts`: **7/7 passed, exit 0**, 15.824 s.
- `native-capability-bridge.standalone.ts`: **9/9 passed, exit 0**, 29.840 s.
- `hierarchical-tools.standalone.ts`: **25/25 passed, exit 0**, 16.882 s.
- `npx tsc -p . --noEmit`: exit 0.
- `npm run build-tests`: exit 0.
- `npx eslint` over the changed areas: exit 0. The single repository-wide lint error
  (`native-live-jarvis.standalone.ts` empty block) is pre-existing and untouched here.
- `native-engine-production.standalone.ts`: 8 passed, 1 failed —
  *"invalid engine configuration is reported and the engine keeps operating"*. Verified
  pre-existing by stashing this work and rerunning the same check on the clean baseline at
  `35bbde89`, which fails identically. It is a legacy harness defect and was not investigated,
  per the assignment constraint.

No full suite was run and no live concurrent-session testing was conducted. Every hierarchy in
the new tests is a fresh synthetic instance; no production conversation, evidence, managed
execution state or credential is involved.

## Alice-side changes

None are required. All three repairs are TypeScript-side and reuse existing protocol mechanisms:

- The native implementation already answers a rejected registration with a `result` carrying
  the register message's identity, so correlating the announcement is sufficient to surface the
  actual reason.
- The native implementation does not acknowledge a *successful* registration, so the TypeScript
  participant reports `announced` or `unconfirmed` rather than `accepted` unless a peer does
  answer. This is reported honestly rather than inferred. An acknowledgement on success would
  make acceptance positively observable, but it is optional and is deliberately not made here:
  the independent Alice repository is not modified and no engine-side change is needed for the
  repairs above.

## Constraints honoured

- Assignments 1–4 preserved: D1 receiver transmission, D2 ancestor selector inheritance,
  D3 complete resource identity and D4 discriminator argument contracts are untouched and still
  verified over the wire.
- The independent Alice repository is not modified.
- Existing protocol mechanisms reused: correlation identities, the `result` settlement contract,
  the memento persistence pattern, `ExecutionRequest.signal` cancellation and the configured
  native-engine settings authority.
- Authorization was not weakened for protocol convenience.
- Legacy harness defects were not investigated.
- No live concurrent-session testing, and no unrelated or full test suites were run.
- Source files stay under 1500 lines: `client.ts` 1110, `index.ts` 1173,
  `registry.ts` 1013, the new test 960, `native-engine-host.ts` 837.

## Not committed

Implementation and verification are complete. The work is left uncommitted for operator
acceptance, per the assignment.