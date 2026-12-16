/**
 * Minimal CTest smoke test for the native engine executable.
 *
 * It runs the engine binary the build actually produced — its path arrives as
 * a compile definition — and requires a successful exit code. Nothing here
 * depends on the editor, a database, a network, inference or JSON.
 */

#include <cstdlib>
#include <iostream>
#include <string>

#ifndef MORIARTY_ENGINE_PATH
#error "MORIARTY_ENGINE_PATH must be defined for the smoke test target."
#endif

int main()
{
    const std::string command = std::string("\"") + MORIARTY_ENGINE_PATH + "\"";
    const int status = std::system(command.c_str());

    if (status != 0)
    {
        std::cout << "engine smoke test failed: exit status " << status << '\n';
        return 1;
    }

    std::cout << "engine smoke test passed: exited 0\n";
    return 0;
}