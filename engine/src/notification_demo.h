#ifndef MORIARTY_ENGINE_NOTIFICATION_DEMO_H
#define MORIARTY_ENGINE_NOTIFICATION_DEMO_H

//
// The Assignment 5 demonstration: database change notification and subsystem
// coordination.
//
// It uses actual SQLite transactions and actual independent native state machines:
//
//  - A producer that commits information to the database and also rolls a
//    transaction back.
//  - A consumer demonstrating the refresh pattern (Pattern A): it receives an
//    indication, then examines the authoritative database and refreshes its own
//    working representation, consolidating several indications into one refresh.
//  - A consumer demonstrating outstanding work discovery (Pattern B): it receives
//    an indication, examines the database with its own relevance criteria,
//    enqueues record identities and revalidates each before settling, so repeated
//    indications cannot execute settled work twice.
//  - An uninterested consumer subscribed to a different information category, and
//    a slow consumer with a tiny bounded queue, neither obstructing a producer.
//  - An unrelated state machine progressing independently.
//  - More than one interested consumer of the same information, and multiple
//    database scopes.
//
// All demonstration databases are isolated from production data under an isolated
// storage root, and the demonstration schema is minimal. No production TypeScript
// database is opened, migrated, modified or assumed.
//
// Graceful shutdown is requested through ordinary external state requests, and
// running the demonstration a second time over the same isolated storage root
// demonstrates recovery of previously committed outstanding information across an
// actual process restart, discovered through ordinary database examination rather
// than by replaying any notification stream.
//

#include <string>

namespace moriarty::engine
{

// Demonstration paths. Empty members fall back to isolated defaults.
struct NotificationDemoPaths
{
    // Sanitized engine configuration fixture unless a file is named.
    std::string engineConfiguration;

    // Isolated database storage root unless a directory is named.
    std::string storageRoot;
};

// Run the notification demonstration and return the process exit status.
int runNotificationDemonstration(const NotificationDemoPaths& paths);

}

#endif // MORIARTY_ENGINE_NOTIFICATION_DEMO_H