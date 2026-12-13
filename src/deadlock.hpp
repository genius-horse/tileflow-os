#pragma once

#include <array>
#include <chrono>
#include <condition_variable>
#include <mutex>
#include <string>
#include <thread>
#include <vector>
#include <nlohmann/json.hpp>

namespace tileflow {

// The monitor grants exclusive, single-instance resources to lab threads only.
// owners_[resource] and requests_[worker] use zero for "none", IDs start at 1.
class DeadlockLab {
public:
    ~DeadlockLab();
    bool start(const std::string& scenario, nlohmann::json& initial);
    nlohmann::json snapshot();

private:
    using Clock = std::chrono::steady_clock;
    using Owners = std::array<int, 4>;
    void work(int id);
    void bankerWork(int id, std::unique_lock<std::mutex>& lock);
    std::array<int, 2> claims(int id) const;
    std::vector<int> available(const Owners& allocation) const;
    std::vector<int> safeOrder(Owners work) const;
    std::vector<int> cycle() const;
    void record(const char* event, int actor = 0);
    nlohmann::json state() const;
    void release(int id);

    std::mutex mutex_;
    std::condition_variable changed_;
    std::vector<std::thread> workers_;
    bool stopping_ = false, running_ = false;
    int count_ = 0, ready_ = 0, completed_ = 0, victim_ = 0;
    unsigned long long run_ = 0;
    Clock::time_point started_;
    std::string scenario_;
    int turn_ = 1;
    Owners owners_{};
    std::array<int, 4> requests_{}, tids_{};
    std::array<std::string, 4> status_{};
    nlohmann::json frames_ = nlohmann::json::array();
};

} // namespace tileflow
