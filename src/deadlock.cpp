#include "deadlock.hpp"

#include <algorithm>
#include <sys/syscall.h>
#include <unistd.h>

namespace tileflow {
using namespace std::chrono_literals;
using Json = nlohmann::json;

DeadlockLab::~DeadlockLab() {
    {
        std::lock_guard lock(mutex_);
        stopping_ = true;
        changed_.notify_all();
    }
    for (auto& worker : workers_) worker.join();
}

bool DeadlockLab::start(const std::string& scenario, Json& initial) {
    std::unique_lock lock(mutex_);
    if (running_ || stopping_) return false;
    // All workers have left the monitor before running_ can be observed false.
    for (auto& worker : workers_) worker.join();
    workers_.clear();
    scenario_ = scenario;
    count_ = scenario == "triple" ? 3 : 2;
    ready_ = completed_ = victim_ = 0;
    owners_.fill(0);
    requests_.fill(0);
    tids_.fill(0);
    status_.fill("starting");
    frames_ = Json::array();
    ++run_;
    started_ = Clock::now();
    running_ = true;
    try {
        for (int id = 1; id <= count_; ++id)
            workers_.emplace_back(&DeadlockLab::work, this, id);
    } catch (...) {
        // No worker can enter until this lock is released.
        stopping_ = true;
        lock.unlock();
        for (auto& worker : workers_) worker.join();
        lock.lock();
        workers_.clear();
        running_ = stopping_ = false;
        throw;
    }
    initial = state();
    return true;
}

Json DeadlockLab::snapshot() {
    std::lock_guard lock(mutex_);
    return state();
}

Json DeadlockLab::state() const {
    return {{"run", run_}, {"scenario", scenario_}, {"running", running_}, {"frames", frames_}};
}

// Each worker can wait for at most one resource. Follow the current holder,
// dropping any non-cyclic prefix (e.g. T1 -> T2 -> T3 -> T2).
std::vector<int> DeadlockLab::cycle() const {
    for (int root = 1; root <= count_; ++root) {
        std::vector<int> path;
        for (int id = root; id; id = owners_[requests_[id]]) {
            auto repeat = std::find(path.begin(), path.end(), id);
            if (repeat != path.end()) return {repeat, path.end()};
            path.push_back(id);
        }
    }
    return {};
}

void DeadlockLab::record(const char* event, int actor) {
    Json tasks = Json::array();
    for (int id = 1; id <= count_; ++id) {
        std::vector<int> held;
        for (int r = 1; r <= count_; ++r)
            if (owners_[r] == id) held.push_back(r);
        tasks.push_back({{"id", id}, {"tid", tids_[id]}, {"held", held}, {"want", requests_[id]},
                         {"wait_for", owners_[requests_[id]]}, {"status", status_[id]}});
    }
    auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(Clock::now() - started_).count();
    frames_.push_back({{"ms", ms}, {"event", event}, {"actor", actor}, {"tasks", std::move(tasks)},
                       {"cycle", cycle()}, {"victim", victim_}});
}

void DeadlockLab::release(int id) {
    requests_[id] = 0;
    for (int& owner : owners_) if (owner == id) owner = 0;
    changed_.notify_all();
}

void DeadlockLab::work(int id) {
    std::unique_lock lock(mutex_);
    if (!running_ || stopping_) return;
    auto pause = [&](auto delay) { return changed_.wait_for(lock, delay, [&] { return stopping_; }); };
    tids_[id] = static_cast<int>(::syscall(SYS_gettid));
    owners_[id] = id;
    status_[id] = "holding";
    if (++ready_ == count_) {
        record("allocated");
        changed_.notify_all();
    }
    changed_.wait(lock, [&] { return stopping_ || ready_ == count_; });
    if (stopping_) return;

    // Stagger the requests for visibility. Only the actual wait graph decides
    // whether to roll back. The control case lets the last holder finish freely.
    if (scenario_ == "wait" && id == count_) {
        if (pause(4200ms)) return;
    } else {
        if (pause(1300ms * id)) return;
        const int resource = id % count_ + 1;
        if (owners_[resource]) {
            requests_[id] = resource;
            status_[id] = "waiting";
            const auto loop = cycle();
            if (!loop.empty()) {
                victim_ = *std::max_element(loop.begin(), loop.end());
                record("detected", id);
                changed_.notify_all();
            } else record("waiting", id);
            changed_.wait(lock, [&] { return stopping_ || !owners_[resource] || victim_ == id; });
            if (stopping_) return;
            // Leave the newly free resource visible before the waiter takes it.
            if (victim_ != id && pause(850ms)) return;
        }
        if (victim_ == id) {
            if (pause(3200ms)) return;
            release(id);
            status_[id] = "rollback";
            record("rollback", id);
            // Retry only after the other workers finish to prevent re-entry
            // into the same cycle. Both resources are then granted atomically.
            changed_.wait(lock, [&] { return stopping_ || completed_ == count_ - 1; });
            if (stopping_ || pause(850ms)) return;
            owners_[id] = id;
        }
        requests_[id] = 0;
        owners_[resource] = id;
        status_[id] = "working";
        record(victim_ == id ? "retry" : "acquired", id);
        if (pause(1550ms)) return;
    }
    release(id);
    status_[id] = "done";
    running_ = ++completed_ != count_;
    record(running_ ? "released" : "finished", id);
}

} // namespace tileflow
