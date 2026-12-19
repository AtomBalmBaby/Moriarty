/**
 * Minimal CTest smoke test for the native engine executable.
 *
 * It runs the engine binary the build actually produced — its path arrives as
 * a compile definition — and requires a successful exit code. Since Mission
 * 11.2 §9 the normal invocation launches the production engine, so the smoke
 * test exercises that production startup explicitly: an operating-system-
 * assigned ephemeral port, an isolated storage root under the temporary
 * directory, and a short graceful duration limit. Nothing here depends on the
 * editor, a database scope outside the isolated root, a network service,
 * inference or JSON.
 */

#include <cstdlib>
#include <iostream>
#include <string>
#include <unistd.h>

#ifndef MORIARTY_ENGINE_PATH
#error "MORIARTY_ENGINE_PATH must be defined for the smoke test target."
#endif

int main()
{
    const std::string storageRoot = "/tmp/moriarty-engine-smoke-" + std::to_string(static_cast<long>(::getpid()));

    const std::string command =
        std::string("\"") + MORIARTY_ENGINE_PATH + "\" --engine --engine-port=0"
        + " --engine-storage-root=" + storageRoot
        + " --demo-duration-ms=1500";

    const int status = std::system(command.c_str());

    if (status != 0)
    {
        std::cout << "engine smoke test failed: exit status " << status << '\n';
        return 1;
    }

    std::cout << "engine smoke test passed: production startup exited 0\n";
    return 0;
}