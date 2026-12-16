/**
 * The smallest independently buildable Moriarty native engine executable.
 *
 * Assignment 1 establishes the development build foundation only. This
 * program identifies the build and exits successfully. It contains no state
 * machine, scheduler, database, communication, codec, bridge, inference or
 * reranker code; those belong to later assignments.
 */

#include <iostream>

namespace
{
    constexpr const char* kBuildIdentity = "Moriarty native engine development build";
    constexpr int kExitSuccess = 0;
}

int main()
{
    std::cout << kBuildIdentity << '\n';
    return kExitSuccess;
}