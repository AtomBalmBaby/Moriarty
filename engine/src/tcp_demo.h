#ifndef MORIARTY_ENGINE_TCP_DEMO_H
#define MORIARTY_ENGINE_TCP_DEMO_H

//
// The Assignment 6 sustained TCP transport demonstration.
//
// This is a demonstration workload over the production transport interfaces. It
// uses real TCP sockets on loopback with isolated operating-system-assigned ports.
// It exposes no functional invocation, no filesystem access, no inference operation
// and no database mutation, and it implements no application protocol: the only
// byte movement it performs is a byte-preserving echo, which is a demonstration
// fixture and not framing, correlation or an invocation mechanism.
//
// It never contacts an inference endpoint, never modifies the operator's firewall,
// production configuration or existing network services, and never binds an
// interface other than loopback unless deliberately configured.
//

#include <cstddef>
#include <cstdint>
#include <string>

namespace moriarty::engine
{

struct TransportDemoPaths
{
    // Isolated listening port. 0 requests an operating-system-assigned ephemeral port,
    // which is the isolated default. A non-zero port that cannot be bound is reported
    // explicitly rather than silently replaced.
    std::int32_t port = 0;

    // Bound the sustained portion of the demonstration in milliseconds. Zero means
    // the demonstration's own bounded phases decide when it finishes.
    long long durationMs = 0;
};

// Run the sustained demonstration. Returns 0 when every demonstrated behaviour was
// observed, and a non-zero code when something could not be demonstrated.
int runTransportDemonstration(const TransportDemoPaths& paths);

// Run as a genuinely separate operating-system process: connect to an endpoint,
// transmit a binary payload, receive the echoed bytes and verify them exactly.
// The demonstration uses this so that at least one verification path involves a
// separate process communicating over real TCP rather than an in-process peer.
int runTransportPeerMode(const std::string& endpoint, std::size_t payloadLength);

}

#endif // MORIARTY_ENGINE_TCP_DEMO_H