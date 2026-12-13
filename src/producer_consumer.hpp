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

// A bounded FIFO independent of the image scheduler. Zero denotes an empty slot.
class ProducerConsumerLab {
public:
    ~ProducerConsumerLab();
    bool start(const std::string& scenario, nlohmann::json& initial);
    nlohmann::json snapshot();

private:
    struct Worker {
        std::string name;
        int tid = 0;
        int transfers = 0;
        std::string status = "ready";
    };
    using Clock = std::chrono::steady_clock;
    static constexpr int capacity = 5;
    void work(int index);
    void record(const char* event, int index, int item = 0, int slot = -1, int peer = -1);
    nlohmann::json state() const;
    void notifyAll();

    std::mutex mutex_;
    std::condition_variable not_empty_, not_full_, timer_;
    std::vector<std::thread> threads_;
    std::vector<Worker> workers_;
    bool stopping_ = false, running_ = false;
    int pairs_ = 0, total_ = 0, ready_ = 0;
    unsigned long long run_ = 0;
    Clock::time_point started_;
    std::string scenario_;
    std::array<int, capacity> slots_{};
    int produced_ = 0, consumed_ = 0;
    int last_put_ = -1, last_take_ = -1;
    nlohmann::json frames_ = nlohmann::json::array();
};

} // namespace tileflow
