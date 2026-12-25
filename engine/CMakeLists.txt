# Moriarty native engine — independently buildable C++ subproject.
#
# This build never requires the TypeScript extension build or VS Code. Native
# build artifacts stay inside this subproject's own build tree, disjoint from
# the extension's out/, .test-build/, moriarty/ and any VSIX path.
#
# Assignment 1 established the build foundation. Assignment 2 added the common
# state machine infrastructure and the registered-instance list processor, plus
# focused native verification. Assignment 2.1 corrected foundation concurrency
# Assignment 3 added the native diagnostic subsystem, the interim stdout
# diagnostic transport and the sustained diagnostics demonstration mode.
# Assignment 3.1 added the JSON processing boundary over the vendored simpleson
# parser, native configuration loading, existing provider configuration
# interpretation and the configuration state machine, plus their focused
# verification and the configuration demonstration mode.
# Assignment 4 added the native SQLite infrastructure over the system SQLite
# C library, named database scopes, the per-scope database execution boundary,
# transactional schema initialization and versioning, the database subsystem
# state machine and the database demonstration mode, plus their focused
# verification.
#
# Assignment 5 added the database change notification contract, SQLite change and
# transaction hook integration, the bounded notification dispatcher, the
# notification state machine, the notification demonstration mode and their
# focused verification.
#
# Assignment 6 added the native TCP transport: the socket RAII boundary,
        # configuration-driven transport settings, bidirectional byte transport with
        # bounded buffering and backpressure, stable connection identity and
        # listener readiness, and the listening, accepted-connection and
        # outbound-connection state machines, plus the transport demonstration mode.
        #
        # There is deliberately still no application message framing, protocol codec,
        # bridge, inference or reranker code here; those belong to later assignments.

cmake_minimum_required(VERSION 3.16)

project(moriarty_engine
        LANGUAGES CXX
        VERSION 0.2.0)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

# Out-of-source configuration is required so generated artifacts cannot land in
# the repository source tree.
if(CMAKE_SOURCE_DIR STREQUAL CMAKE_BINARY_DIR)
    message(FATAL_ERROR
        "The native engine must be configured out of source. "
        "Use: cmake -S engine -B engine/build")
endif()

if(MSVC)
    add_compile_options(/W4 /WX)
else()
    add_compile_options(-Wall -Wextra -Wpedantic -Werror)
    if(CMAKE_CXX_COMPILER_ID MATCHES "GNU|Clang|AppleClang")
        add_compile_options(-Wimplicit-fallthrough=3)
    endif()
endif()

# Optional sanitizer verification for the concurrency-sensitive checks. This is
# a build configuration choice only; it adds no dependency and does not change
# the default build. Accepted values: thread, address, undefined, or empty.
set(MORIARTY_ENGINE_SANITIZER "" CACHE STRING
    "Optional native sanitizer: thread, address, undefined or empty.")

if(NOT MORIARTY_ENGINE_SANITIZER STREQUAL "" AND NOT MSVC)
    if(MORIARTY_ENGINE_SANITIZER STREQUAL "thread")
        add_compile_options(-fsanitize=thread -g)
        add_link_options(-fsanitize=thread)
    elseif(MORIARTY_ENGINE_SANITIZER STREQUAL "address")
        add_compile_options(-fsanitize=address,undefined -g)
        add_link_options(-fsanitize=address,undefined)
    elseif(MORIARTY_ENGINE_SANITIZER STREQUAL "undefined")
        add_compile_options(-fsanitize=undefined -g)
        add_link_options(-fsanitize=undefined)
    else()
        message(FATAL_ERROR
            "MORIARTY_ENGINE_SANITIZER must be thread, address, undefined or empty.")
    endif()
endif()

enable_testing()

# The system SQLite C library. Found through pkg-config; the engine links the
# system library rather than vendoring an amalgamation or a second embedded
# database implementation.
find_package(PkgConfig REQUIRED)
pkg_check_modules(MORIARTY_SQLITE3 REQUIRED sqlite3)

# The system libcurl library: the mature, lightweight HTTP client for inference
# provider communication. HTTP and TLS are not implemented in the engine; the
# system library provides them, found through pkg-config like the SQLite library.
pkg_check_modules(MORIARTY_LIBCURL REQUIRED libcurl)

# The system OpenSSL libcrypto library: the established SHA-1 digest and base64
# encoding used by the browser interface's WebSocket handshake. No cryptographic
# primitive is reimplemented in the engine; it is found through pkg-config like
# the SQLite and libcurl libraries.
pkg_check_modules(MORIARTY_LIBCRYPTO REQUIRED libcrypto)

# Common infrastructure, shared by the development executable and the tests so
# verification exercises the production interfaces rather than a copy.
#
# The vendored JSON parser is compiled into the core library here. Its own types
# are used only inside engine/src/json.cpp, so no parser type crosses the JSON
# processing boundary. See engine/third_party/simpleson/PROVENANCE.md.
add_library(moriarty_engine_core
    src/state_machine.cpp
    src/state_machine_list.cpp
    src/diagnostic.cpp
    src/json.cpp
    src/text_sanitize.cpp
    src/configuration.cpp
    src/provider_configuration.cpp
    third_party/simpleson/json.cpp
    src/configuration_loader.cpp
    src/sqlite.cpp
    src/database.cpp
    src/change_notification.cpp
    src/session_commit_notifier.cpp
    src/activity_notifier.cpp
    src/transport.cpp
    src/tcp_transport.cpp
    src/protocol.cpp
    src/protocol_capabilities.cpp
    src/protocol_session.cpp
    src/web_socket.cpp
    src/web_session.cpp
    src/process_execution.cpp
    src/execution_deadlines.cpp
    src/execution_monitor.cpp
    src/native_capabilities.cpp
    src/engine_settings.cpp
    src/project_registry.cpp
    src/sse_parser.cpp
    src/http_stream.cpp
    src/openai_compatible_provider.cpp
    src/model_tool_adapter.cpp
    src/inference_capabilities.cpp
    src/session.cpp
    src/session_context.cpp
    src/session_capabilities.cpp
    src/agent_loop.cpp
    src/mission_commander.cpp
    src/threaded_registry.cpp
    src/tool_workers.cpp
    src/tool_repetition.cpp
    src/outgoing_inference.cpp
    src/provider_connection.cpp
    src/capability_demo.cpp
    src/production_startup.cpp
    src/protocol_demo.cpp
)
target_include_directories(moriarty_engine_core PUBLIC include)
target_include_directories(moriarty_engine_core SYSTEM PUBLIC ${MORIARTY_SQLITE3_INCLUDE_DIRS})
target_include_directories(moriarty_engine_core SYSTEM PUBLIC ${MORIARTY_LIBCURL_INCLUDE_DIRS})
target_link_libraries(moriarty_engine_core PUBLIC ${MORIARTY_SQLITE3_LIBRARIES})
target_link_libraries(moriarty_engine_core PUBLIC ${MORIARTY_LIBCURL_LIBRARIES})
target_include_directories(moriarty_engine_core SYSTEM PUBLIC ${MORIARTY_LIBCRYPTO_INCLUDE_DIRS})
target_link_libraries(moriarty_engine_core PUBLIC ${MORIARTY_LIBCRYPTO_LIBRARIES})

add_executable(moriarty-engine
    src/main.cpp
    src/demo_state_machines.cpp
    src/configuration_demo.cpp
    src/database_demo.cpp
    src/notification_demo.cpp
    src/tcp_demo.cpp)
target_link_libraries(moriarty-engine PRIVATE moriarty_engine_core)
target_compile_definitions(moriarty-engine PRIVATE
    MORIARTY_ENGINE_FIXTURE_DIR="${CMAKE_CURRENT_SOURCE_DIR}/tests/fixtures")

# Minimal executable smoke test: runs the built engine and requires a
# successful exit code. The engine path is supplied as a compile definition so
# the test exercises the actual artifact rather than a copy.
add_executable(engine_smoke_test tests/smoke_test.cpp)
target_compile_definitions(engine_smoke_test PRIVATE
    MORIARTY_ENGINE_PATH="$<TARGET_FILE:moriarty-engine>")
add_test(NAME engine_smoke COMMAND engine_smoke_test)

# Focused state machine verification. One executable, one named CTest per
# verification area, so each area has its own real exit code. The first eleven
# checks are the Assignment 2 behavioural coverage; the remaining nine are the
# Assignment 2.1 regression coverage.
add_executable(state_machine_test tests/state_machine_test.cpp)
target_link_libraries(state_machine_test PRIVATE moriarty_engine_core)

set(STATE_MACHINE_CHECKS
    ordered-progression
    instance-independence
    waiting
    state-owned-transitions
    timing
    external-state-access
    concurrent-interaction
    dynamic-registration
    garbage-collection
    shutdown
    diagnostic-independence
    coherent-snapshot
    request-last-wins
    request-after-consumption
    request-concurrency
    destruction-outside-mutex
    accounting-concurrency
    duplicate-registration
    processor-ownership
    external-finished-handling)

foreach(check IN LISTS STATE_MACHINE_CHECKS)
    add_test(NAME state_machine_${check}
             COMMAND state_machine_test ${check})
endforeach()

# Focused diagnostic verification. One executable, one named CTest per area,
# so each area has its own real exit code.
add_executable(engine_diagnostics_test tests/diagnostics_test.cpp)
target_link_libraries(engine_diagnostics_test PRIVATE moriarty_engine_core)

set(DIAGNOSTIC_CHECKS
    diagnostic-instance-identity
    implementation-state-naming
    coherent-state-timing
    registration-retirement-visibility
    diagnostics-without-consumer
    slow-consumer-isolation
    bounded-diagnostic-buffering
    diagnostic-record-serialization
    foundation-perfect-forwarding
    foundation-claim-restriction
    finished-versus-graceful-shutdown
    diagnostic-machine-lifecycle)

foreach(check IN LISTS DIAGNOSTIC_CHECKS)
    add_test(NAME diagnostics_${check}
             COMMAND engine_diagnostics_test ${check})
endforeach()

# Focused JSON boundary verification.
add_executable(engine_json_test tests/json_test.cpp)
target_link_libraries(engine_json_test PRIVATE moriarty_engine_core)

set(JSON_CHECKS
    json-valid-parse
    json-serialize-round-trip
    json-unicode-and-surrogate-pairs
    json-escaped-strings
    json-nested-structures
    json-malformed-input-rejection
    json-control-character-escaping
    json-nesting-depth-bound)

foreach(check IN LISTS JSON_CHECKS)
    add_test(NAME ${check} COMMAND engine_json_test ${check})
endforeach()

# Focused configuration loading verification. The fixtures are sanitized and
# live in the source tree, so their location is supplied as a compile definition.
add_executable(engine_configuration_test tests/configuration_test.cpp)
target_link_libraries(engine_configuration_test PRIVATE moriarty_engine_core)
target_compile_definitions(engine_configuration_test PRIVATE
    MORIARTY_ENGINE_FIXTURE_DIR="${CMAKE_CURRENT_SOURCE_DIR}/tests/fixtures")

set(CONFIGURATION_CHECKS
    configuration-file-access-failure
    configuration-parse-failure
    configuration-root-not-object
    configuration-required-values
    configuration-optional-values-and-defaults
    configuration-invalid-value-types
    configuration-nested-and-array-access)

foreach(check IN LISTS CONFIGURATION_CHECKS)
    add_test(NAME ${check} COMMAND engine_configuration_test ${check})
endforeach()

# Focused provider configuration compatibility verification.
add_executable(engine_provider_configuration_test tests/provider_configuration_test.cpp)
target_link_libraries(engine_provider_configuration_test PRIVATE moriarty_engine_core)
target_compile_definitions(engine_provider_configuration_test PRIVATE
    MORIARTY_ENGINE_FIXTURE_DIR="${CMAKE_CURRENT_SOURCE_DIR}/tests/fixtures")

set(PROVIDER_CONFIGURATION_CHECKS
    provider-object-keyed-format
    provider-array-format
    provider-role-resolution
    provider-multiple-providers-and-roles
    provider-settings-retrieval
    provider-specific-option-preservation
    provider-credential-reference-without-disclosure
    provider-invalid-entry-reporting
    provider-communication-distinction)

foreach(check IN LISTS PROVIDER_CONFIGURATION_CHECKS)
    add_test(NAME ${check} COMMAND engine_provider_configuration_test ${check})
endforeach()

# Focused configuration lifecycle verification.
add_executable(engine_configuration_loader_test tests/configuration_loader_test.cpp)
target_link_libraries(engine_configuration_loader_test PRIVATE moriarty_engine_core)
target_compile_definitions(engine_configuration_loader_test PRIVATE
    MORIARTY_ENGINE_FIXTURE_DIR="${CMAKE_CURRENT_SOURCE_DIR}/tests/fixtures")

set(CONFIGURATION_LOADER_CHECKS
    loader-readiness-after-successful-load
    loader-failure-reporting
    loader-independent-progression
    loader-without-diagnostic-consumer
    loader-shutdown-settling)

foreach(check IN LISTS CONFIGURATION_LOADER_CHECKS)
    add_test(NAME ${check} COMMAND engine_configuration_loader_test ${check})
endforeach()

# Focused database infrastructure verification. Each check gets its own real
# exit code. Database fixtures live in isolated scratch directories created by
# the test itself; no production database is touched.
add_executable(engine_database_test tests/database_test.cpp)
target_link_libraries(engine_database_test PRIVATE moriarty_engine_core)
target_compile_definitions(engine_database_test PRIVATE
    MORIARTY_ENGINE_FIXTURE_DIR="${CMAKE_CURRENT_SOURCE_DIR}/tests/fixtures")

set(DATABASE_CHECKS
    database-create-and-reopen
    database-statement-lifecycle
    database-parameter-binding-and-results
    database-transaction-commit-and-rollback
    database-error-propagation
    database-schema-initialization
    database-schema-version-recognition
    database-settings-from-configuration
    database-scope-resolution-isolation
    database-configuration-readiness-gating
    database-subsystem-lifecycle
    database-concurrent-submission
    database-write-contention
    database-independent-progress
    database-bounded-submission
    database-shutdown-with-outstanding-work
    database-durable-recovery
    database-resource-cleanup
    database-diagnostic-visibility)

foreach(check IN LISTS DATABASE_CHECKS)
    add_test(NAME ${check} COMMAND engine_database_test ${check})
endforeach()

# Focused database change notification verification. Each check gets its own real
# exit code. Every database lives in an isolated scratch directory created by the
# test itself; no production database is touched.
add_executable(engine_change_notification_test tests/change_notification_test.cpp)
target_link_libraries(engine_change_notification_test PRIVATE moriarty_engine_core)

set(CHANGE_NOTIFICATION_CHECKS
    notification-commit-publishes
    notification-rollback-suppression
    notification-failed-commit-suppression
    notification-multiple-changes-one-transaction
    notification-scope-isolation
    notification-relevance-filtering
    notification-multiple-subscribers
    notification-subscription-registration-retirement
    notification-consolidation
    notification-bounded-buffering-overflow
    notification-slow-consumer-isolation
    notification-independent-progression
    notification-duplicate-indications
    notification-outstanding-work-revalidation
    notification-initialization-with-committed-information
    notification-recovery-after-process-restart
    notification-graceful-shutdown-cleanup
    notification-diagnostic-visibility
    notification-publication-after-transaction-completion
    notification-publication-after-autocommit-completion
    notification-not-visible-before-committed-information
    notification-commit-bridge
    activity-notification-bridge
    notification-savepoint-rollback-semantics)

foreach(check IN LISTS CHANGE_NOTIFICATION_CHECKS)
    add_test(NAME ${check} COMMAND engine_change_notification_test ${check})
endforeach()

# Focused TCP transport verification. Each check gets its own real exit code.
# Every connection uses loopback networking on isolated operating-system-assigned
# ports. No production network service, firewall or configuration is touched, and
# the transport is exercised through real sockets rather than simulated queues.
add_executable(engine_transport_test tests/transport_test.cpp)
target_link_libraries(engine_transport_test PRIVATE moriarty_engine_core)

set(TRANSPORT_CHECKS
    transport-socket-resource-lifecycle
    transport-listener-initialization
    transport-bind-failure-and-error-propagation
    transport-outbound-connection-success
    transport-outbound-connection-failure
    transport-multiple-independent-connections
    transport-bidirectional-data-transfer
    transport-binary-payload-preservation
    transport-partial-reads-and-writes
    transport-temporary-unavailability
    transport-establishment-timeout
    transport-bounded-send-buffering
    transport-bounded-receive-buffering
    transport-slow-peer-isolation
    transport-backpressure
    transport-orderly-peer-closure
    transport-unexpected-peer-closure
    transport-connection-identity-and-stale-reference
    transport-retired-identity-bookkeeping-released
    transport-resolution-abandonment-does-not-block
    transport-dynamic-admission-and-retirement
    transport-independent-state-machine-progression
    transport-graceful-shutdown-with-pending-activity
    transport-separate-process-communication
    transport-operation-without-clients
    transport-settings-from-configuration
    transport-diagnostics-visibility)

foreach(check IN LISTS TRANSPORT_CHECKS)
    add_test(NAME ${check} COMMAND engine_transport_test ${check})
endforeach()

# Focused universal communication protocol verification. Each check gets its own real
# exit code. Real TCP sockets over loopback on isolated operating-system-assigned ports
# are used throughout; the protocol is never simulated with in-memory queues. The shared
# golden vectors under engine/protocol/fixtures are the authority for frame bytes, so
# neither implementation defines the layout by asserting its own output.
add_executable(engine_protocol_test tests/protocol_test.cpp)
target_link_libraries(engine_protocol_test PRIVATE moriarty_engine_core)
target_include_directories(engine_protocol_test PRIVATE src)
target_link_libraries(engine_protocol_test PRIVATE moriarty_engine_core)
target_compile_definitions(engine_protocol_test PRIVATE
    MORIARTY_PROTOCOL_FIXTURE_DIR="${CMAKE_CURRENT_SOURCE_DIR}/protocol/fixtures")

set(PROTOCOL_CHECKS
    protocol-golden-frame-encoding
    protocol-incremental-framing
    protocol-invalid-and-oversized-frames
    protocol-identifier-precision-and-unicode
    protocol-message-validation
    protocol-capability-registration-and-discovery
    protocol-local-invocation
    protocol-session-interoperability
    protocol-correlation-handling
    protocol-connection-loss-with-outstanding-requests
    protocol-bounded-storage-and-backpressure
    protocol-independent-progression-and-no-clients
    protocol-diagnostics-visibility)

foreach(check IN LISTS PROTOCOL_CHECKS)
    add_test(NAME ${check} COMMAND engine_protocol_test ${check})
endforeach()

# Focused UTF-8 validation, repair and character-boundary verification
# (Mission 21). The observed failure was a provider rejecting a request with an
# invalid UTF-8 decoding error, and the first repair attempt corrupted outgoing
# requests by refusing valid ASCII. Each check gets its own real exit code; no
# database, provider configuration, credential or production file is involved.
add_executable(engine_text_sanitize_test tests/text_sanitize_test.cpp)
target_link_libraries(engine_text_sanitize_test PRIVATE moriarty_engine_core)

set(TEXT_SANITIZE_CHECKS
    text-sanitize-valid-utf8-accepted
    text-sanitize-invalid-sequences-repaired
    text-truncate-character-boundary
    text-sanitize-large-body-linearity
)

foreach(check IN LISTS TEXT_SANITIZE_CHECKS)
    add_test(NAME ${check} COMMAND engine_text_sanitize_test ${check})
endforeach()

# Focused native capability verification. Each check gets its own real exit code. Filesystem
# operations run against real temporary files created inside an isolated storage root by the
# test itself; nothing outside it is touched and no production data is involved. The session
# integration check uses real TCP sockets on an isolated operating-system-assigned port.
add_executable(engine_native_capabilities_test tests/native_capabilities_test.cpp)
target_link_libraries(engine_native_capabilities_test PRIVATE moriarty_engine_core)
target_include_directories(engine_native_capabilities_test PRIVATE src)

set(NATIVE_CAPABILITY_CHECKS
    native-filesystem-write-and-read
    native-filesystem-delete-real-and-missing
    native-filesystem-delete-failure
    native-filesystem-list-and-stat
    native-filesystem-structured-errors
    native-filesystem-concurrent-invocations
    native-filesystem-independent-progression
    native-filesystem-deferred-settlement-and-cancellation
    native-filesystem-bounded-concurrency
    native-filesystem-registration-and-discovery
    native-filesystem-diagnostic-visibility
    native-filesystem-session-integration
    native-bash-run
    native-filesystem-character-boundary-truncation)

foreach(check IN LISTS NATIVE_CAPABILITY_CHECKS)
    add_test(NAME ${check} COMMAND engine_native_capabilities_test ${check})
endforeach()

# Focused verification of the one bounded, cancellable child process execution.
# Each check gets its own real exit code; no production data is involved.
add_executable(engine_execution_process_test tests/execution_process_test.cpp)
target_link_libraries(engine_execution_process_test PRIVATE moriarty_engine_core)

set(EXECUTION_PROCESS_CHECKS
    execution-stdin-blocking-removed
    execution-normal
    execution-deadline
    execution-cancellation
    execution-descendant-grace
    execution-empty-command
    execution-reuse-consecutive
    execution-independent-concurrent
    execution-listening-socket-not-inherited
    execution-shutdown-reaps-outstanding-child)

foreach(check IN LISTS EXECUTION_PROCESS_CHECKS)
    add_test(NAME ${check} COMMAND engine_execution_process_test ${check})
endforeach()

# Focused verification of the independent execution deadline monitor and the
# terminal settlement of an unrecoverable invocation, over the real SessionStore
# and database harness in an isolated scratch root.
add_executable(engine_execution_monitor_test tests/execution_monitor_test.cpp)
target_link_libraries(engine_execution_monitor_test PRIVATE moriarty_engine_core)

set(EXECUTION_MONITOR_CHECKS
    monitor-expiry-cancel-unknown
    monitor-cancel-unsettled
    monitor-restart-recovery
    monitor-uncaptured-origin)

foreach(check IN LISTS EXECUTION_MONITOR_CHECKS)
    add_test(NAME ${check} COMMAND engine_execution_monitor_test ${check})
endforeach()

# Focused native source-editing verification (Mission 11.9). Each check gets its
# own real exit code. Every file lives in an isolated temporary directory created
# by the test itself; the operator's real workspaces, projects and databases are
# never opened, modified or assumed. Project isolation runs against two distinct
# worktree directories inside the isolated root, and no VS Code instance is
# connected or required.
add_executable(engine_source_edit_test tests/source_edit_test.cpp)
target_link_libraries(engine_source_edit_test PRIVATE moriarty_engine_core)

set(SOURCE_EDIT_CHECKS
    source-edit-create-and-replace
    source-edit-read-lines-and-fingerprint
    source-edit-bounded-range
    source-edit-line-operations
    source-edit-replace-text
    source-edit-multiple-edits-one-snapshot
    source-edit-stale-fingerprint
    source-edit-ambiguous-and-overlapping-edits
    source-edit-unicode-whitespace-line-endings
    source-edit-project-isolation
    source-edit-authorization-boundaries
    source-edit-registration-and-catalog
    source-edit-multiline-content
    source-edit-append
    source-edit-stale-fingerprint-recovery
    source-edit-invalid-edit-requests
)

foreach(check IN LISTS SOURCE_EDIT_CHECKS)
    add_test(NAME ${check} COMMAND engine_source_edit_test ${check})
endforeach()

# Focused inference provider verification. Each check gets its own real exit code.
# An isolated local HTTP test server on an operating-system-assigned loopback port
# serves scripted SSE responses; no production network service, provider
# configuration or credential is touched, and no live inference is involved.
add_executable(engine_inference_test tests/inference_test.cpp)
target_link_libraries(engine_inference_test PRIVATE moriarty_engine_core)

set(INFERENCE_CHECKS
    inference-sse-fragmented-delivery
    inference-thinking-and-content
    inference-multiple-tool-calls
    inference-malformed-tool-call
    inference-provider-error
    inference-connection-loss
    inference-timeout
    inference-cancellation
    inference-concurrent-requests
    inference-independent-progression
    inference-clean-shutdown
    inference-model-discovery
    inference-tool-adapter-translation
    inference-provider-absence
    inference-no-global-state
    inference-frame-reader-retention
    inference-final-sse-record-and-drainage
    inference-session-integration
    inference-common-tool-parameters
    inference-purpose-metadata
    inference-invocation-purpose-setting
    inference-rejected-tool-calls-interpretation
    inference-invalid-utf8-request-repaired
    inference-valid-utf8-request-preserved)

foreach(check IN LISTS INFERENCE_CHECKS)
    add_test(NAME ${check} COMMAND engine_inference_test ${check})
endforeach()

# Focused session persistence and context management verification. Each check gets its
# own real exit code. Every database lives in an isolated scratch directory created by
# the test itself; no production database is touched and no live inference is involved.
add_executable(engine_session_test tests/session_test.cpp)
target_link_libraries(engine_session_test PRIVATE moriarty_engine_core)

set(SESSION_CHECKS
    session-create-and-list
    session-record-commit-once
    session-inference-commit-once
    session-rejected-tool-call-evidence
    session-truthful-outcomes
    session-unresolved-tool-relationships
    session-history-after-filtering
    session-large-history-shrinkage
    session-history-window-delivery
    session-history-window-chronology
    session-budget-and-headroom
    session-essential-fit-failure
    session-active-candidate-coexistence
    session-candidate-reconciliation-before-promotion
    session-promotion-safe-boundary
    session-promotion-changes-projection-without-changing-was
    session-compaction-economics
    session-handoff-preserves-session
    session-handoff-pending-execution-identities
    session-repetition-detection
    session-todos
    session-now-observability
    session-now-origin-timestamps
    session-restart-recovery
    session-independent-progression
    session-graceful-shutdown
    session-capability-invoke
    session-historical-chronology
    session-purpose-persistence
    session-reasoning-budget-persistence
    session-origin-defaulting)

foreach(check IN LISTS SESSION_CHECKS)
    add_test(NAME ${check} COMMAND engine_session_test ${check})
endforeach()

# Focused native agentic loop verification (Mission 11.1). Each check gets its own
# real exit code. The actual production AgentLoop state machine runs in its own
# independently executing thread through the threaded registry, its provider
# connection consumes the outgoing inference queue through the production
# provider interface over an isolated scripted fixture server, and tool workers
# execute through the real native filesystem capability against real temporary
# files inside an isolated storage root. No substitute agentic loop, no directly
# invoked tools standing in for model-generated invocations, and no manual forcing
# of subsequent inference states.
add_executable(engine_agent_loop_test tests/agent_loop_test.cpp)
target_link_libraries(engine_agent_loop_test PRIVATE moriarty_engine_core)

set(AGENT_LOOP_CHECKS
    agent-loop-end-to-end
    agent-loop-multiple-cycles
    agent-loop-failed-tool
    agent-loop-pause-resume
    agent-loop-pending-dispositions
    agent-loop-cancellation
    agent-loop-graceful-shutdown
    agent-loop-multiple-sessions
    agent-loop-restart-recovery
    agent-loop-incomplete-tool-call
    agent-loop-failed-request
    agent-loop-request-identity-uniqueness
    agent-loop-existing-session-instruction
    agent-loop-recovery-cycle
    agent-loop-context-authority
    agent-loop-capacity-communication
    agent-loop-instruction-commit-once
    agent-loop-settled-results-are-history
    agent-loop-bash-run
    agent-loop-bash-project-workspace
    agent-loop-project-capability-routing
    agent-loop-legacy-session-routing
    agent-loop-source-edit-cycle
    agent-loop-tool-repetition-interception
    agent-loop-tool-repetition-interleaved
    agent-loop-repetition-corrective-disabled
    agent-loop-repetition-corrective-auto-continue
    agent-loop-reasoning-budget-request-parameters
    agent-loop-reasoning-budget-off-ladder-refused
    agent-loop-reasoning-budget-unsupported-provider
    agent-loop-rejected-tool-corrective)

foreach(check IN LISTS AGENT_LOOP_CHECKS)
    add_test(NAME ${check} COMMAND engine_agent_loop_test ${check})
endforeach()

# Focused Mission Commander continuation verification (Mission 13.2). Each check gets its
# own real exit code. The actual production state machines run: the Mission Commander in
# its own independently executing thread, the AgentLoop and its provider connection over an
# isolated scripted fixture server, and tool workers through the real native capabilities.
# The Mission 13.1 premature-termination failure is reproduced with a scripted provider:
# the model requests and consumes tool results, then returns a successful terminal
# response without tool calls while mission work remains outstanding; the Mission
# Commander establishes a continuation obligation and resumes progression without an
# operator message. Every database lives in an isolated scratch directory created by the
# test itself; no production database, provider configuration or credential is touched.
add_executable(engine_mission_commander_test tests/mission_commander_test.cpp)
target_link_libraries(engine_mission_commander_test PRIVATE moriarty_engine_core)

set(MISSION_COMMANDER_CHECKS
    commander-premature-termination
    commander-self-continuation
    commander-mission-complete
    commander-await-operator
    commander-auto-continue-disabled
    commander-operator-continue-pause
    commander-outstanding-request
    commander-repeated-termination
    commander-two-sessions
    commander-restart-recovery
    commander-task-observation
    commander-disposition-validation
    commander-origin-session-cycle
    commander-repetition-corrective
    commander-rejected-tool-corrective
    commander-auto-continue-default)

foreach(check IN LISTS MISSION_COMMANDER_CHECKS)
    add_test(NAME ${check} COMMAND engine_mission_commander_test ${check})
endforeach()

# Focused verification of the tool repetition intervention. Each check gets its
# own real exit code. The actual production interfaces run: the SessionStore's
# single bounded retrieval over the existing session database, the deterministic
# admission decision, the real ToolWorker through the real native filesystem
# capability and the registry's remote router for a participant-supplied
# capability, and the real Mission Commander observation. Every database lives
# in an isolated scratch directory created by the test itself; no production
# database, provider configuration or credential is touched.
add_executable(engine_tool_repetition_test tests/tool_repetition_test.cpp)
target_link_libraries(engine_tool_repetition_test PRIVATE moriarty_engine_core)

set(TOOL_REPETITION_CHECKS
    repetition-admission-query
    repetition-lookback-setting
    repetition-interleaved-matches-triggered
    repetition-alternating-matches-triggered
    repetition-changed-result-prevents-interception
    repetition-expired-window
    repetition-session-isolation
    repetition-refused-result-is-not-an-execution
    repetition-worker-native
    repetition-worker-remote
    repetition-query-plan)

foreach(check IN LISTS TOOL_REPETITION_CHECKS)
    add_test(NAME ${check} COMMAND engine_tool_repetition_test ${check})
endforeach()

# Focused independent-thread registry verification (Mission 11.1, §1–§2, §11).
# Each check gets its own real exit code. Registered instances execute on their
# own OS execution threads; the operating system schedules them.
add_executable(engine_threaded_registry_test tests/threaded_registry_test.cpp)
target_link_libraries(engine_threaded_registry_test PRIVATE moriarty_engine_core)

set(THREADED_REGISTRY_CHECKS
    registry-independent-execution
    registry-waiting-non-obstruction
    registry-short-lived-retirement
    registry-persistent-worker-identity
    registry-shutdown-join
    registry-duplicate-registration
)

foreach(check IN LISTS THREADED_REGISTRY_CHECKS)
    add_test(NAME threaded_registry_${check}
             COMMAND engine_threaded_registry_test ${check})
endforeach()

# Focused verification of the browser interface hosting (Mission 11.2). Each check gets
# its own real exit code. Real TCP sockets over loopback on isolated operating-system-
# assigned ports are used throughout: the same listening endpoint serves HTTP static
# delivery from an isolated temporary web root created by the test itself, the existing
# native protocol framing, and WebSocket as another transport for the universal
# capability protocol. No production network service, database or credential is touched.
add_executable(engine_web_test tests/web_test.cpp)
target_link_libraries(engine_web_test PRIVATE moriarty_engine_core)

set(WEB_CHECKS
    web-http-static-index
    web-http-static-asset
    web-http-unknown-path
    web-http-traversal-rejected
    web-http-keep-alive
    web-native-protocol-interop
    web-ws-handshake-rfc6455
    web-ws-origin-rejected
    web-ws-host-rejected
    web-ws-discovery-and-invocation
    web-ws-fragmented-frames
    web-ws-close-handshake
    web-graceful-shutdown
    web-ws-projects-without-vscode
)

foreach(check IN LISTS WEB_CHECKS)
    add_test(NAME ${check} COMMAND engine_web_test ${check})
endforeach()

# Focused project identity, permanent storage and workspace resolution verification
# (Mission 11.7). Each check gets its own real exit code. Every database, every
# workspace and every configuration lives in an isolated temporary directory created
# by the test itself; the operator's real configuration, projects and databases are
# never opened, modified or assumed.
add_executable(engine_project_test tests/project_test.cpp)
target_link_libraries(engine_project_test PRIVATE moriarty_engine_core)
target_include_directories(engine_project_test PRIVATE src)

set(PROJECT_CHECKS
    project-config-defaults
    project-config-precedence
    project-config-invalid-rejection
    project-storage-isolation
    project-register-two-worktrees
    project-identity-persistence
    project-session-association-persistence
    project-workspace-filesystem-both-projects
    project-bash-working-directory
    project-no-cross-project-contamination
    project-unassociated-session-access
)

foreach(check IN LISTS PROJECT_CHECKS)
    add_test(NAME ${check} COMMAND engine_project_test ${check})
endforeach()