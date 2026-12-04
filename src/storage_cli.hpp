#pragma once

#include <string>
#include <vector>

namespace tileflow {
std::string cache_benchmark_json();
std::string cache_benchmark_json(const std::string& scenario, const std::vector<unsigned>& capacities = {});
}
