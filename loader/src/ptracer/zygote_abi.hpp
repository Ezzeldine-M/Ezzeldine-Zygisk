#pragma once

#include <sys/types.h>

#include <string>
#include <string_view>

#include "types.hpp"

// Forward declaration to break circular dependency
class AppMonitor;

/**
 * @brief Manages all state and logic for a single target architecture (ABI).
 *
 * This class is responsible for tracking the status of Zygote and the helper
 * daemon for a specific ABI (e.g., 64-bit). It handles crash-loop detection,
 * daemon creation, and pre-injection safety checks.
 */
class ZygoteAbiManager {
public:
    static constexpr int CRASH_LOOP_RETRY_COUNT = 5;
    static constexpr int CRASH_LOOP_WINDOW_SECONDS = 30;

    ZygoteAbiManager(AppMonitor& monitor, bool is_64bit);

    // Public Interface for event handling
    bool handle_daemon_exit_if_match(int pid, int process_status);
    const char* check_and_prepare_injection();

    // Public methods for state modification
    const Status& get_status() const;
    void notify_injected();
    void set_daemon_info(std::string_view info);
    void set_daemon_crashed(std::string_view error);

    // An ABI is served only when its tracer binary was installed for this
    // device's architecture. customize.sh installs bin/zygisk-ptrace64 on
    // 64-bit devices, bin/zygisk-ptrace32 on 32-bit ones, and both on a 64-bit
    // device that can also run 32-bit apps. A manager that is not enabled is
    // never handed a target, never forks a daemon and never writes a status
    // row, so an ABI this install does not carry is absent instead of broken.
    bool enabled() const { return enabled_; }
    void set_enabled(bool value) { enabled_ = value; }

    // Set when injection kept failing with no working zygote. That ABI is then
    // left alone for the rest of the boot so the device can finish booting,
    // while any other served ABI keeps working.
    bool gave_up() const { return gave_up_; }

    const char* tracer_path() const { return tracer_path_; }

    // The last pid this ABI handed to the injector, so the same process is
    // never stopped and injected twice.
    pid_t last_target_pid() const { return last_target_pid_; }
    void set_last_target_pid(pid_t pid) { last_target_pid_ = pid; }

    const char* const abi_name_;
    const std::string program_path_;

private:
    bool is_in_crash_loop();
    bool ensure_daemon_created();

    bool enabled_ = false;
    bool gave_up_ = false;
    pid_t last_target_pid_ = -1;
    Status status_;
    StartCounter counter;

    const char* const tracer_path_;
    AppMonitor& monitor_;
};
