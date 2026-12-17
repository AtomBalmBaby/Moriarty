#ifndef MORIARTY_ENGINE_DATABASE_DEMO_H
#define MORIARTY_ENGINE_DATABASE_DEMO_H

//
// The Assignment 4 database demonstration.
//
// It proves that multiple independent state machines can use durable storage
// without obstructing one another, using actual SQLite databases and actual
// native state machine execution:
//
//  1. Initialization of independent database scopes.
//  2. Submission and completion of database operations.
//  3. Parameterized insertion and retrieval.
//  4. Transaction commit and rollback.
//  5. Independent progress of unrelated state machines during database
//     contention or delayed operations.
//  6. Isolation between project scopes.
//  7. Graceful database shutdown.
//  8. Recovery of committed information after connection close (and after a
//     process restart when the demonstration is run a second time).
//
// All demonstration databases are isolated from production data: they live
// under an explicitly isolated storage root (temporary directory by default).
// The engine configuration it reads is a sanitized fixture. No production
// TypeScript database is opened, migrated, modified or assumed.
//

#include <string>

namespace moriarty::engine
{

// Demonstration paths. Empty members fall back to isolated defaults.
struct DatabaseDemoPaths
{
    // Sanitized engine configuration fixture unless a file is named.
    std::string engineConfiguration;

    // Isolated database storage root unless a directory is named.
    std::string storageRoot;
};

// Run the database demonstration and return the process exit status.
int runDatabaseDemonstration(const DatabaseDemoPaths& paths);

}

#endif // MORIARTY_ENGINE_DATABASE_DEMO_H