#include "control_client.hpp"
#include <cpp-httplib/httplib.h>

#include <algorithm>
#include <chrono>
#include <cstdint>
#include <cstdlib>
#include <limits>
#include <set>
#include <utility>
#include <sys/socket.h>
#include <sys/un.h>

namespace tileflow {
namespace {

constexpr std::size_t max_control_body = 64 * 1024;
constexpr const char* unavailable = "网页控制服务暂不可用，请稍后重试";
constexpr const char* shortcut_required = "当前浏览器尚未验证该账号，请使用密码登录";

bool valid_token(const std::string& token) {
    return token.size() >= 32 && token.size() <= 256 &&
        std::all_of(token.begin(), token.end(), [](unsigned char ch) {
            return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') ||
                   (ch >= '0' && ch <= '9') || ch == '-' || ch == '_';
        });
}

using Json = nlohmann::json;

std::int64_t now() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
}

bool fixed_account(const std::string& username) {
    return username == "alice" || username == "bob" || username == "admin";
}

std::int64_t expiry(const Json& value, bool shortcut = false) {
    if (!value.is_number_integer() || (value.is_number_unsigned() &&
        value.get<std::uint64_t>() > static_cast<std::uint64_t>(std::numeric_limits<std::int64_t>::max())))
        throw ControlClientError(unavailable);
    const auto result = value.get<std::int64_t>();
    if (result <= now()) {
        if (shortcut) throw ShortcutUnauthorized(shortcut_required);
        throw ControlClientError(unavailable);
    }
    return result;
}

Json shortcut_accounts(const Json& result) {
    if (!result.contains("accounts") || !result["accounts"].is_array() || result["accounts"].size() > 3)
        throw ControlClientError(unavailable);
    std::set<std::string> unique;
    for (const auto& value : result["accounts"]) {
        if (!value.is_string()) throw ControlClientError(unavailable);
        const auto name = value.get<std::string>();
        if (!fixed_account(name) || !unique.insert(name).second) throw ControlClientError(unavailable);
    }
    return result["accounts"];
}

Json internal_request(const char* endpoint, const Json& request, bool shortcut = false) {
    const char* configured = std::getenv("TILEFLOW_CONTROL_SOCKET");
    if (!configured || !*configured)
        throw ControlClientError("网页控制服务尚未启用");
    const std::string path(configured);
    if (path.front() != '/' || path.size() >= sizeof(sockaddr_un::sun_path))
        throw ControlClientError(unavailable);

    const auto body = request.dump(-1, ' ', false, Json::error_handler_t::replace);
    if (body.size() > max_control_body) throw ControlClientError(unavailable);

    // The explicit host/port constructor does not parse the path as an URL.
    // AF_UNIX confines this call to the local helper; there is no HTTP proxy,
    // redirect following, or caller-supplied request path.
    httplib::Client helper(path, 80);
    helper.set_address_family(AF_UNIX);
    helper.set_connection_timeout(2);
    helper.set_read_timeout(3);
    helper.set_write_timeout(3);
    helper.set_payload_max_length(max_control_body);
    helper.set_follow_location(false);
    const auto response = helper.Post(endpoint, body, "application/json");
    if (response && response->status == 401 && shortcut) throw ShortcutUnauthorized(shortcut_required);
    if (!response || response->status != 200 || response->body.size() > max_control_body)
        throw ControlClientError(unavailable);

    const auto result = Json::parse(response->body, nullptr, false);
    if (!result.is_object()) throw ControlClientError(unavailable);
    return result;
}

}

nlohmann::json create_control_session(const std::string& username,
                                      const nlohmann::json& summary) {
    // Do not forward helper errors, debug fields, or malformed bearer tokens.
    // No helper response or credential is included in an error.
    const auto result = internal_request("/internal/session", {{"username", username}, {"summary", summary}});
    if (!result.contains("token") || !result["token"].is_string() ||
        !valid_token(result["token"].get<std::string>()) ||
        !result.contains("expires_at") || !result["expires_at"].is_number_integer() ||
        !result.contains("capabilities") || !result["capabilities"].is_object())
        throw ControlClientError(unavailable);
    expiry(result["expires_at"]);
    Json capabilities = Json::object();
    for (const auto* action : {"benchmark", "crash", "backup", "restore"}) {
        if (!result["capabilities"].contains(action) || !result["capabilities"][action].is_boolean())
            throw ControlClientError(unavailable);
        capabilities[action] = result["capabilities"][action];
    }
    return {{"token", result["token"]}, {"expires_at", result["expires_at"]},
            {"capabilities", std::move(capabilities)}};
}

nlohmann::json create_recovery_watch() {
    const auto result = internal_request("/internal/watch", Json::object());
    if (!result.contains("token") || !result["token"].is_string() ||
        !valid_token(result["token"].get<std::string>()) || !result.contains("expires_at"))
        throw ControlClientError(unavailable);
    return {{"token", result["token"]}, {"expires_at", expiry(result["expires_at"])}};
}

nlohmann::json issue_shortcut_session(const std::string& username, std::int64_t main_expires_at,
                                      const std::string& previous_token) {
    if (!fixed_account(username) || main_expires_at <= now()) throw ControlClientError(unavailable);
    Json body = {{"username", username}, {"expires_at", main_expires_at}};
    if (valid_token(previous_token)) body["token"] = previous_token;
    const auto result = internal_request("/internal/shortcuts/issue", body, true);
    if (!result.contains("token") || !result["token"].is_string() ||
        !valid_token(result["token"].get<std::string>()) || !result.contains("expires_at"))
        throw ControlClientError(unavailable);
    const auto expires = expiry(result["expires_at"], true);
    if (expires > main_expires_at || expires > now() + 60 * 60 * 1000)
        throw ControlClientError(unavailable);
    const auto accounts = shortcut_accounts(result);
    if (accounts.empty()) throw ControlClientError(unavailable);
    return {{"token", result["token"]}, {"expires_at", expires}, {"accounts", accounts}};
}

nlohmann::json resolve_shortcut_session(const std::string& token, const std::string& username) {
    if (!valid_token(token) || (!username.empty() && !fixed_account(username)))
        throw ShortcutUnauthorized(shortcut_required);
    Json body = {{"token", token}};
    if (!username.empty()) body["username"] = username;
    const auto result = internal_request("/internal/shortcuts/resolve", body, true);
    if (!result.contains("expires_at")) throw ControlClientError(unavailable);
    const auto expires = expiry(result["expires_at"], true);
    if (expires > now() + 60 * 60 * 1000) throw ControlClientError(unavailable);
    if (username.empty()) return {{"accounts", shortcut_accounts(result)}, {"expires_at", expires}};
    const std::string role = username == "admin" ? "admin" : "user";
    if (!result.contains("username") || !result["username"].is_string() ||
        !result.contains("role") || !result["role"].is_string() ||
        result["username"].get<std::string>() != username || result["role"].get<std::string>() != role)
        throw ControlClientError(unavailable);
    return {{"username", username}, {"role", role}, {"expires_at", expires}};
}

void revoke_shortcut_session(const std::string& token) {
    if (!valid_token(token)) throw ShortcutUnauthorized(shortcut_required);
    const auto result = internal_request("/internal/shortcuts/revoke", {{"token", token}}, true);
    if (!result.contains("revoked") || !result["revoked"].is_boolean() || !result["revoked"].get<bool>())
        throw ControlClientError(unavailable);
}

}
