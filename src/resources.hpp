#pragma once
#include <nlohmann/json.hpp>
#include <string>

namespace tileflow {
// Only call with server-owned worker records after the admin check.
nlohmann::json resource_sample(const std::string& image, const nlohmann::json& workers);
}
