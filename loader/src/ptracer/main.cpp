#include "main.hpp"

#include <err.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

#include <cerrno>
#include <csignal>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string_view>

#include "daemon.hpp"  // For GetTmpPath
#include "logging.hpp"
#include "monitor.hpp"

// Use string_view literals for efficient, allocation-free string comparisons.
using namespace std::string_view_literals;

const char *const kWorkDirectory = WORK_DIRECTORY;

// The main entry point for the monitoring process.
void init_monitor() {
    LOGI("Ezz Zygisk %s", ZKSU_VERSION);

    // Boot-loop fail-safe: zygisk-init.sh latches this flag after several
    // consecutive boots that never proved healthy (service.sh's health
    // witness never got to clear the counter). Running with no injection at
    // all is better than keeping the device in a reboot cycle; the user
    // re-enables by removing the flag file.
    std::string failsafe_flag = zygiskd::GetTmpPath() + "/injection_disabled";
    if (access(failsafe_flag.c_str(), F_OK) == 0) {
        LOGE("Boot-loop fail-safe latched (%s): injection disabled. Fix the offending module, then remove the flag to re-enable.",
             failsafe_flag.c_str());
        return;
    }

    // All logic is now encapsulated in an AppMonitor instance.
    AppMonitor monitor;
    if (!monitor.prepare_environment()) {
        exit(1);
    }
    monitor.run();

    LOGI("exit");
}

// The entry point for the command-line control utility.
void send_control_command(Command cmd) {
    int sockfd = socket(PF_UNIX, SOCK_DGRAM | SOCK_CLOEXEC, 0);
    if (sockfd == -1) err(EXIT_FAILURE, "socket");

    struct sockaddr_un addr{
        .sun_family = AF_UNIX,
        .sun_path = {0},
    };
    socklen_t socklen = sizeof(sa_family_t);

    // The monitor prefers the neutral socket directory and falls back to the
    // work directory; the sender has to look in both, in the same order.
    const std::string dirs[] = {kSocketDir, zygiskd::GetTmpPath()};
    ssize_t nsend = -1;
    for (const auto &dir : dirs) {
        memset(addr.sun_path, 0, sizeof(addr.sun_path));
        snprintf(addr.sun_path, sizeof(addr.sun_path), "%s/%s", dir.c_str(),
                 AppMonitor::SOCKET_NAME);
        socklen = sizeof(sa_family_t) + strlen(addr.sun_path);
        nsend = sendto(sockfd, (void *) &cmd, sizeof(cmd), 0, (sockaddr *) &addr, socklen);
        if (nsend != -1) break;
    }
    if (nsend == -1) {
        err(EXIT_FAILURE, "send");
    } else if (nsend != sizeof(cmd)) {
        fprintf(stderr, "send %zu != %zu\n", nsend, sizeof(cmd));
        exit(1);
    }
    printf("command sent\n");
    close(sockfd);
}

// --- Command Handler Declarations ---

namespace {

/// The zygote this process is about to attach to.
///
/// The monitor freezes zygote with SIGSTOP, detaches, and forks this process to
/// do the injection. A zygote left frozen means no system_server and no boot, so
/// any exit that can be caught resumes it before the process dies. A SIGKILL
/// cannot be caught, which is why the monitor also resumes it on the failure
/// path in handle_trace below.
pid_t g_traced_zygote = -1;

void resume_zygote_and_die(int sig) {
    if (g_traced_zygote > 0) {
        kill(g_traced_zygote, SIGCONT);
        g_traced_zygote = -1;
    }
    signal(sig, SIG_DFL);
    raise(sig);
}

void arm_zygote_resume_guard(pid_t pid) {
    g_traced_zygote = pid;
    for (const int sig : {SIGSEGV, SIGBUS, SIGILL, SIGFPE, SIGABRT}) {
        signal(sig, resume_zygote_and_die);
    }
}

}  // namespace

static void print_usage(const char *tool_name);
static int handle_monitor();
static int handle_trace(int argc, char **argv);
static int handle_ctl(int argc, char **argv);
static int handle_version();

/**
 * @brief Main entry point for the Ezz Zygisk command-line interface.
 *
 * This function acts as a dispatcher, parsing the first command-line argument
 * to determine the desired mode of operation (e.g., monitor, trace, ctl)
 * and delegating the work to a corresponding handler function.
 */
int main(int argc, char **argv) {
    // This initialization is for the daemon's internal logic, not for CLI output.
    zygiskd::Init(kWorkDirectory);

    if (argc < 2) {
        print_usage(argv[0]);
        return EXIT_FAILURE;
    }

    // Delegate to the appropriate handler based on the command.
    const auto command = std::string_view(argv[1]);
    if (command == "monitor"sv) {
        return handle_monitor();
    } else if (command == "trace"sv) {
        return handle_trace(argc, argv);
    } else if (command == "ctl"sv) {
        return handle_ctl(argc, argv);
    } else if (command == "version"sv) {
        return handle_version();
    } else {
        fprintf(stderr, "error: unknown command '%s'\n", argv[1]);
        print_usage(argv[0]);
        return EXIT_FAILURE;
    }
}

/**
 * @brief Prints the tool's version and usage information to standard error.
 *        Usage is typically printed in response to an error.
 * @param tool_name The name of the executable, typically argv[0].
 */
static void print_usage(const char *tool_name) {
    fprintf(stderr, "Ezz Zygisk Tracer %s\n", ZKSU_VERSION);
    fprintf(stderr,
            "usage: %s monitor | trace <pid> [--restart] | ctl <start|stop|exit> | version\n",
            tool_name);
}

/**
 * @brief Handles the 'monitor' command.
 *
 * Initializes the Zygote monitoring daemon.
 */
static int handle_monitor() {
    printf("starting monitor mode...\n");
    init_monitor();
    // This function is long-running and typically won't return here.
    return EXIT_SUCCESS;
}

/**
 * @brief Handles the 'trace' command.
 *
 * Parses the PID and optional flags, then initiates the ptrace injection.
 */
static int handle_trace(int argc, char **argv) {
    if (argc < 3) {
        fprintf(stderr, "error: trace command requires a PID\n");
        print_usage(argv[0]);
        return EXIT_FAILURE;
    }

    // --- Robust PID Parsing ---
    char *end_ptr;
    errno = 0;  // Reset errno before the call
    long pid_val = strtol(argv[2], &end_ptr, 10);

    // Validate the conversion
    if (*end_ptr != '\0' || errno != 0 || pid_val <= 0) {
        fprintf(stderr, "error: invalid PID specified: '%s'\n", argv[2]);
        return EXIT_FAILURE;
    }
    pid_t pid = static_cast<pid_t>(pid_val);
    printf("preparing to trace PID: %d\n", pid);

    // The monitor froze this zygote with SIGSTOP before handing it over. If this
    // process goes away without resuming it, zygote stays stopped for good: init
    // never reaches `on boot`, the boot animation never starts, and the phone
    // sits on the boot logo until someone force-reboots it. Every exit this
    // process can catch resumes it first.
    arm_zygote_resume_guard(pid);

    // Handle optional --restart flag.
    if (argc >= 4 && argv[3] == "--restart"sv) {
        printf("zygote restart requested...\n");
        zygiskd::ZygoteRestart();
    }

    if (!trace_zygote(pid)) {
        // Do NOT kill zygote here. Killing it makes init respawn app_process,
        // the monitor catches the fresh zygote, the injection fails the same
        // way, and the device sits in a boot loop that Magisk's own boot-loop
        // protection cannot break (magiskd never reaches boot-completed to
        // write its counter). A failed injection now leaves zygote running
        // without the runtime: the phone boots, Zygisk modules stay inactive,
        // and this line in logcat and in /data/adb/ezzzygisk/ezzzygisk.log
        // says why.
        fprintf(stderr,
                "error: failed to trace zygote (pid %d); leaving it running without the "
                "runtime instead of killing it\n",
                pid);
        LOGE("injection failed for zygote pid %d; leaving zygote alive un-injected (no kill, no loop)",
             pid);
        // The monitor froze this zygote with SIGSTOP before the hand-over, and
        // a failed attach may leave it stopped. SIGCONT is a no-op when it is
        // already running.
        kill(pid, SIGCONT);
        return EXIT_FAILURE;
    }

    printf("successfully attached and injected into PID: %d\n", pid);
    return EXIT_SUCCESS;
}

/**
 * @brief Handles the 'ctl' (control) command.
 *
 * Sends a control command to a running daemon instance.
 */
static int handle_ctl(int argc, char **argv) {
    if (argc < 3) {
        fprintf(stderr, "error: ctl command requires an action (start|stop|exit)\n");
        print_usage(argv[0]);
        return EXIT_FAILURE;
    }

    const auto action = std::string_view(argv[2]);
    printf("sending control command: '%s'\n", argv[2]);

    if (action == "start"sv) {
        send_control_command(START);
    } else if (action == "stop"sv) {
        send_control_command(STOP);
    } else if (action == "exit"sv) {
        send_control_command(EXIT);
    } else {
        fprintf(stderr, "error: unknown ctl action: '%s'\n", argv[2]);
        print_usage(argv[0]);
        return EXIT_FAILURE;
    }
    return EXIT_SUCCESS;
}

/**
 * @brief Handles the 'version' command.
 *
 * Prints the tool's version number to standard output.
 */
static int handle_version() {
    printf("Ezz Zygisk Tracer %s\n", ZKSU_VERSION);
    return EXIT_SUCCESS;
}
