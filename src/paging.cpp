#include "paging.hpp"

#include <algorithm>
#include <array>
#include <cstdint>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

namespace tileflow {
namespace {
using Json = nlohmann::json;
constexpr std::array<const char*, 4> policies{"fifo", "lru", "clock", "opt"};
constexpr int max_capacity = 8;

struct Reference {
    int page;
    bool write;
};

struct Frame {
    int page = -1;
    int stamp = -1;  // FIFO insertion time or LRU last access. Empty frames win first.
    bool dirty = false;
    bool bit = false;
};

struct Config {
    std::string policy;
    int capacity;
};

int bounded(const Json& value, int low, std::uint64_t high, const char* message) {
    // Check before narrowing. Negative JSON integers also exceed high as uint64_t.
    if (!value.is_number_integer() || value.get<std::uint64_t>() > high || value.get<int>() < low)
        throw std::invalid_argument(message);
    return value.get<int>();
}

Config config(const Json& side) {
    if (!side.is_object() || side.size() != 2) throw std::invalid_argument("请指定置换算法和页框数");
    const auto policy = side.at("policy").get<std::string>();
    if (std::find(policies.begin(), policies.end(), policy) == policies.end())
        throw std::invalid_argument("不支持的页面置换算法");
    return {policy, bounded(side.at("capacity"), 1, max_capacity, "页框数应为 1 至 8 的整数")};
}

// Pick the page used farthest in the future. The lowest slot breaks ties
// between pages that never appear again.
int optimal_slot(const std::vector<Frame>& frames, const std::vector<Reference>& trace, int index) {
    auto farthest = trace.begin() + index;
    int slot = 0;
    for (int i = 0; i < static_cast<int>(frames.size()); ++i) {
        if (frames[i].page == -1) return i;
        const auto next = std::find_if(trace.begin() + index + 1, trace.end(),
                                      [&](Reference ref) { return ref.page == frames[i].page; });
        if (next > farthest) {
            farthest = next;
            slot = i;
        }
    }
    return slot;
}

// Both the playback and the fault curves use exactly this transition function.
int simulate(const std::vector<Reference>& trace, const Config& cfg, Json* steps = nullptr) {
    std::vector<Frame> frames(cfg.capacity);
    const bool clock = cfg.policy == "clock";
    int hand = 0, faults = 0, replacements = 0, writebacks = 0;
    for (int t = 0; t < static_cast<int>(trace.size()); ++t) {
        const auto ref = trace[t];
        int slot = 0;
        while (slot < cfg.capacity && frames[slot].page != ref.page) ++slot;
        const bool hit = slot < cfg.capacity;
        int evicted = -1;
        bool writeback = false;
        std::vector<int> cleared;
        if (hit) {
            Frame& frame = frames[slot];
            if (cfg.policy == "lru") frame.stamp = t;
            if (clock) frame.bit = true;
            if (ref.write) frame.dirty = true;
        } else {
            ++faults;
            if (clock) {
                // Record even the final victim if a full sweep clears all bits.
                while (frames[hand].bit) {
                    frames[hand].bit = false;
                    if (steps) cleared.push_back(hand);
                    hand = (hand + 1) % cfg.capacity;
                }
                slot = hand;
                hand = (hand + 1) % cfg.capacity;
            } else if (cfg.policy == "opt") {
                slot = optimal_slot(frames, trace, t);
            } else {
                const auto oldest = std::min_element(frames.begin(), frames.end(),
                    [](const Frame& a, const Frame& b) { return a.stamp < b.stamp; });
                slot = static_cast<int>(oldest - frames.begin());
            }
            evicted = frames[slot].page;
            writeback = frames[slot].dirty;
            if (evicted != -1) ++replacements;
            if (writeback) ++writebacks;
            frames[slot] = {ref.page, t, ref.write, clock};
        }

        if (!steps) continue;
        Json pages = Json::array(), dirty = Json::array(), bits = Json::array();
        for (const auto& frame : frames) {
            pages.push_back(frame.page == -1 ? Json(nullptr) : Json(frame.page));
            dirty.push_back(frame.dirty);
            bits.push_back(frame.bit);
        }
        steps->push_back({{"frames", std::move(pages)}, {"dirty", std::move(dirty)}, {"bits", std::move(bits)},
                          {"hand", clock ? Json(hand) : Json(nullptr)}, {"cleared", std::move(cleared)},
                          {"slot", slot}, {"hit", hit}, {"evicted", evicted == -1 ? Json(nullptr) : Json(evicted)},
                          {"writeback", writeback}, {"hits", t + 1 - faults}, {"faults", faults},
                          {"replacements", replacements}, {"writebacks", writebacks}});
    }
    return faults;
}

Json playback(const std::vector<Reference>& trace, const Config& cfg) {
    Json steps = Json::array();
    simulate(trace, cfg, &steps);
    return {{"policy", cfg.policy}, {"capacity", cfg.capacity}, {"steps", std::move(steps)}};
}
} // namespace

Json paging_experiment(const Json& request) {
    if (!request.is_object() || request.size() != 3) throw std::invalid_argument("请指定访问序列和两组置换方案");
    const auto& input = request.at("trace");
    if (!input.is_array() || input.empty() || input.size() > 64)
        throw std::invalid_argument("请提供 1 至 64 次页面访问");
    std::vector<Reference> trace;
    for (const auto& item : input) {
        if (!item.is_object() || item.size() != 2 || !item.at("write").is_boolean())
            throw std::invalid_argument("每次访问应包含页号和读写标记");
        trace.push_back({bounded(item.at("page"), 0, 999, "页号应为 0 至 999 的整数"), item.at("write").get<bool>()});
    }
    const auto left = config(request.at("left")), right = config(request.at("right"));
    Json curves = Json::object();
    for (const auto policy : policies) {
        auto& curve = curves[policy];
        for (int n = 1; n <= max_capacity; ++n) curve.push_back(simulate(trace, {policy, n}));
    }
    return {{"trace", input}, {"left", playback(trace, left)}, {"right", playback(trace, right)},
            {"curves", std::move(curves)}};
}
} // namespace tileflow
