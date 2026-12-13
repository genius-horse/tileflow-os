#pragma once

#include <nlohmann/json.hpp>

namespace tileflow {

// A cold start per run. No access to the live Disk cache or the scheduler.
nlohmann::json paging_experiment(const nlohmann::json& request);

} // namespace tileflow
