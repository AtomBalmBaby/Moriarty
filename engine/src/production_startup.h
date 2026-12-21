#ifndef MORIARTY_ENGINE_PRODUCTION_STARTUP_H
#define MORIARTY_ENGINE_PRODUCTION_STARTUP_H

//
// The native engine's normal operational startup path.
//
// This is the engine's production startup, distinct from every synthetic
// demonstration mode. It initializes the existing subsystems through their own
// state machines, using the existing infrastructure unchanged:
//
//  - Configuration initialization through the configuration loader state
//    machine and its readiness store (Assignment 3.1).
//  - Durable database scopes through the database subsystem state machine and
//    its readiness store (Assignment 4).
//  - Committed-change notification through the notification dispatcher and the
//    notification subsystem state machine (Assignment 5).
//  - The listening TCP endpoint through the listening state machine over the
//    existing byte transport (Assignment 6).
//  - The universal communication protocol sessions admitted over that endpoint,
//    serving registered capabilities and diagnostic subscriptions (Assignment 7).
//  - The native filesystem capabilities through the universal capability
//    contract (Assignment 8).
//  - Live engine diagnostics published through the existing diagnostic
//    subsystem to subscribed participants over the protocol (Assignment 3/7).
//
// There is no central dependency manager: each subsystem observes readiness
// locally in its own states. The engine operates correctly with no inference
// provider, no connected extension and no diagnostic consumer. Disconnecting a
// participant does not terminate the engine. SIGINT and SIGTERM request
// graceful shutdown through the machines' own states.
//
// A configured engine configuration file is read through the existing
// configuration loader; database settings come from its "database" section
// through the existing configuration retrieval, with defined defaults when it
// names none. An explicitly selected storage root overrides the configured
// storage root for isolated development and verification, and also serves as
// the base directory of the native filesystem capabilities.
//
// A port that cannot be bound is reported explicitly and the engine exits with
// failure; it is never silently reselected.
//

#include <chrono>
#include <string>

namespace moriarty::engine
{

struct ProductionEnginePaths
{
    // The listening port. Moriarty's documented default is 1701 on loopback.
    // Zero requests an operating-system-assigned ephemeral port.
    std::int32_t port = 1701;

    // Whether the port was explicitly named on the command line. An explicit
    // argument prevails over the engine configuration file; an unnamed port
    // takes the configured value (Mission 11.7, §1).
    bool portExplicit = false;
    // An explicitly selected engine configuration file. Empty names none.
    std::string engineConfiguration;

    // An explicitly selected existing Moriarty provider configuration file.
    // Empty names none. It is read through the existing provider configuration
    // interpretation and never disclosed or contacted.
    std::string providerConfiguration;

    // An explicit storage root for database scopes and the base directory of
    // the native filesystem capabilities. Empty uses the configured default
    // from the engine configuration's "database" section.
    std::string storageRoot;

    // The directory the browser interface's static assets are served from.
    // Empty disables static delivery and is reported per request, never silently
    // accommodated. Mission 11.2: the same listening endpoint also serves HTTP and
    // WebSocket browser connections while preserving the existing native protocol.
    std::string webRoot;


    // Graceful stop after this many milliseconds. Zero runs until signalled.
    long long durationMs = 0;

    // Observation interval for the diagnostic state machine.
    std::chrono::milliseconds diagnosticInterval{ 250 };
};

// Run the production engine and return its exit code.
int runProductionEngine(const ProductionEnginePaths& paths);

}

#endif // MORIARTY_ENGINE_PRODUCTION_STARTUP_H