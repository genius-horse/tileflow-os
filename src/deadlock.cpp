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
    count_ = scenario == "pair" ? 2 : 3;
    turn_ = 1;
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
        if (scenario_ == "banker") {
            std::vector<int> need;
            for (int r : claims(id))
                if (status_[id] != "done" && owners_[r] != id) need.push_back(r);
            tasks.back()["maximum"] = claims(id);
            tasks.back()["need"] = need;
        }
    }
    auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(Clock::now() - started_).count();
    frames_.push_back({{"ms", ms}, {"event", event}, {"actor", actor}, {"tasks", std::move(tasks)},
                       {"cycle", cycle()}, {"victim", victim_}});
    if (scenario_ == "banker") {
        frames_.back()["available"] = available(owners_);
        frames_.back()["sequence"] = safeOrder(owners_);
    }
}

void DeadlockLab::release(int id) {
    requests_[id] = 0;
    for (int& owner : owners_) if (owner == id) owner = 0;
    changed_.notify_all();
}

// One unit of each resource. Each worker declares its two maximum claims up
// front, using the same resource order as the three-worker deadlock example.
std::array<int, 2> DeadlockLab::claims(int id) const {
    return {id, id % count_ + 1};
}

std::vector<int> DeadlockLab::available(const Owners& allocation) const {
    std::vector<int> free;
    for (int r = 1; r <= count_; ++r)
        if (!allocation[r]) free.push_back(r);
    return free;
}

// Banker's safety test. In this single-instance model work[r] == 0 means
// available. A claim already held by the worker is excluded from its Need.
// This works on a copy and returns no partial sequence for an unsafe state.
std::vector<int> DeadlockLab::safeOrder(Owners work) const {
    std::array<bool, 4> finish{};
    std::vector<int> result;
    while (static_cast<int>(result.size()) < count_ - completed_) {
        int candidate = 0;
        for (int id = 1; id <= count_; ++id) {
            if (finish[id] || status_[id] == "done") continue;
            const auto maximum = claims(id);
            if (std::all_of(maximum.begin(), maximum.end(), [&](int r) {
                return !work[r] || work[r] == id;
            })) {
                candidate = id;
                break;
            }
        }
        if (!candidate) return {};
        finish[candidate] = true;
        result.push_back(candidate);
        for (auto& owner : work) if (owner == candidate) owner = 0;
    }
    return result;
}

void DeadlockLab::bankerWork(int id, std::unique_lock<std::mutex>& lock) {
    auto pause = [&](auto delay) { return changed_.wait_for(lock, delay, [&] { return stopping_; }); };
    while (true) {
        changed_.wait(lock, [&] { return stopping_ || turn_ == id; });
        if (stopping_) return;
        const auto maximum = claims(id);
        const int resource = owners_[maximum[0]] == id ? maximum[1] : maximum[0];
        // Both candidates come from Max. Never overwrite a current grant,
        // even in the tentative copy used for the safety test.
        const bool free = !owners_[resource];
        Owners trial = owners_;
        if (free) trial[resource] = id;
        const auto order = free ? safeOrder(trial) : std::vector<int>{};
        const bool approved = !order.empty();
        if (approved) {
            owners_ = trial;
            requests_[id] = 0;
            status_[id] = resource == maximum[1] ? "working" : "holding";
        } else {
            requests_[id] = resource;
            status_[id] = free ? "deferred" : "waiting";
        }
        record(approved ? "granted" : status_[id].c_str(), id);
        if (free) {
            frames_.back()["trial"] = {{"resource", resource}, {"safe", approved},
                                       {"available", available(trial)}, {"sequence", order}};
        }
        if (pause(approved ? 1550ms : 3700ms)) return;

        const bool done = status_[id] == "working";
        if (done) {
            release(id);
            status_[id] = "done";
            running_ = ++completed_ != count_;
            record(running_ ? "released" : "finished", id);
            if (!running_ || pause(950ms)) return;
        }

        // Present the first requests in ID order. After that, let a safe
        // pending request retry as soon as possible, otherwise follow Work.
        turn_ = 0;
        for (int i = 1; i <= count_ && !turn_; ++i)
            if (status_[i] == "ready") turn_ = i;
        for (int i = 1; i <= count_ && !turn_; ++i) {
            const int r = requests_[i];
            if (r && !owners_[r]) {
                Owners retry = owners_;
                retry[r] = i;
                if (!safeOrder(retry).empty()) turn_ = i;
            }
        }
        // All committed states are safe and the last completion returned above.
        if (!turn_) turn_ = safeOrder(owners_).front();
        changed_.notify_all();
        if (done) return;
    }
}

void DeadlockLab::work(int id) {
    std::unique_lock lock(mutex_);
    if (!running_ || stopping_) return;
    auto pause = [&](auto delay) { return changed_.wait_for(lock, delay, [&] { return stopping_; }); };
    tids_[id] = static_cast<int>(::syscall(SYS_gettid));
    const bool banker = scenario_ == "banker";
    if (!banker) owners_[id] = id;
    status_[id] = banker ? "ready" : "holding";
    if (++ready_ == count_) {
        if (!banker) record("allocated");
        changed_.notify_all();
    }
    changed_.wait(lock, [&] { return stopping_ || ready_ == count_; });
    if (stopping_) return;

    if (banker) return bankerWork(id, lock);

    // Stagger the requests for visibility. Only the wait graph decides rollback.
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
    release(id);
    status_[id] = "done";
    running_ = ++completed_ != count_;
    record(running_ ? "released" : "finished", id);
}

} // namespace tileflow
