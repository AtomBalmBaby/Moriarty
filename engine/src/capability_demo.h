#ifndef MORIARTY_CAPABILITY_DEMO_H
#define MORIARTY_CAPABILITY_DEMO_H

//
// The native capability demonstration mode (Assignment 8).
//
// This is real capability execution, not a synthetic fixture. It serves the native
// filesystem capabilities through the universal capability contract and publishes live
// native state machine diagnostics to subscribed participants over TCP, using the existing
// diagnostic subsystem and its record contract unchanged.
//
// Isolation: every filesystem operation of this demonstration runs against an isolated
// storage root created for the run, never against the operator's working tree or any
// production data. No production conversation, evidence, managed execution state,
// credential or inference operation is involved.
//
// Disconnecting a participant does not terminate the engine. The engine operates correctly
// while no participant is connected, and it shuts down gracefully through its own states.
//

#include <chrono>
#include <string>

#include "moriarty/engine/native_capabilities.h"

namespace moriarty::engine
{

struct CapabilityDemonstrationPaths
{
    // The listening port. Zero requests an operating-system-assigned ephemeral port.
    std::int32_t port = 0;

    // Isolated storage root for demonstration filesystem operations. Empty means a
    // temporary directory created for this run.
    std::string storageRoot;

    // Graceful stop after this many milliseconds. Zero runs until signalled.
    long long durationMs = 0;

    // Observation interval for the diagnostic state machine.
    std::chrono::milliseconds diagnosticInterval{ 250 };
};

// Run the demonstration and return its exit code.
int runCapabilityDemonstration(const CapabilityDemonstrationPaths& paths);

}

#endif // MORIARTY_CAPABILITY_DEMO_H