#pragma once

#include <nlohmann/json.hpp>
#include <cstdint>
#include <stdexcept>
#include <string>

namespace tileflow {

class ControlClientError : public std::runtime_error {
public:
    using std::runtime_error::runtime_error;
};

class ShortcutUnauthorized : public ControlClientError {
public:
    using ControlClientError::ControlClientError;
};

// Mint a short-lived control session through the configured local Unix socket.
// The caller must authenticate the administrator before calling this function.
nlohmann::json create_control_session(const std::string& username,
                                      const nlohmann::json& summary);

nlohmann::json create_recovery_watch();

// Shortcut grants are independent of privileged control-session bearers.
// Issue is only called after password verification, using the main session's
// actual server-side expiry. Resolve never refreshes a grant.
nlohmann::json issue_shortcut_session(const std::string& username,
                                      std::int64_t main_expires_at,
                                      const std::string& previous_token = {});
nlohmann::json resolve_shortcut_session(const std::string& token,
                                        const std::string& username = {});
void revoke_shortcut_session(const std::string& token);

}
