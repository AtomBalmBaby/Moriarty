// Standalone reproduction of the engine's runGitCapture against the hung
// session's workspace, to see whether Git hangs under fork/pipe/chdir.
#include <cstdio>
#include <csignal>
#include <cstring>
#include <string>
#include <vector>
#include <unistd.h>
#include <sys/wait.h>

bool runGitCapture(const std::string& workspace, const std::vector<std::string>& arguments,
                   std::string& stdoutText, std::string& stderrText, int& exitCode)
{
    int outputPipe[2]; int errorPipe[2];
    if (::pipe(outputPipe) != 0 || ::pipe(errorPipe) != 0) { exitCode = -1; return false; }
    const pid_t child = ::fork();
    if (child < 0)
    {
        exitCode = -1; ::close(outputPipe[0]); ::close(outputPipe[1]);
        ::close(errorPipe[0]); ::close(errorPipe[1]); return false;
    }
    if (child == 0)
    {
        ::dup2(outputPipe[1], STDOUT_FILENO); ::dup2(errorPipe[1], STDERR_FILENO);
        ::close(outputPipe[0]); ::close(outputPipe[1]); ::close(errorPipe[0]); ::close(errorPipe[1]);
        if (::chdir(workspace.c_str()) != 0) _exit(127);
        std::vector<char*> argv; argv.push_back(const_cast<char*>("git"));
        for (const std::string& argument : arguments) argv.push_back(const_cast<char*>(argument.c_str()));
        argv.push_back(nullptr); ::execvp("git", argv.data()); _exit(127);
    }
    ::close(outputPipe[1]); ::close(errorPipe[1]);
    char buffer[4096]; ssize_t bytes = 0;
    while ((bytes = ::read(outputPipe[0], buffer, sizeof(buffer))) > 0) stdoutText.append(buffer, static_cast<std::size_t>(bytes));
    while ((bytes = ::read(errorPipe[0], buffer, sizeof(buffer))) > 0) stderrText.append(buffer, static_cast<std::size_t>(bytes));
    ::close(outputPipe[0]); ::close(errorPipe[0]);
    int status = 0; ::waitpid(child, &status, 0);
    exitCode = WIFEXITED(status) ? WEXITSTATUS(status) : -1;
    return exitCode == 0;
}

int main(int argc, char** argv)
{
    const std::string workspace = argc > 1 ? argv[1] : "/tmp/moriarty-11-9-acceptance";

    std::printf("capturing git rev-parse --show-toplevel in %s\n", workspace.c_str());
    std::fflush(stdout);

    std::string out, err;
    int code = 0;
    const bool ok = runGitCapture(workspace, { "rev-parse", "--show-toplevel" }, out, err, code);

    std::printf("ok=%d exitCode=%d stdout='%s' stderr='%s'\n", ok ? 1 : 0, code, out.c_str(), err.c_str());
    return 0;
}