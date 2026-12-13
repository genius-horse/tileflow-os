#include "producer_consumer.hpp"

#include <sys/syscall.h>
#include <unistd.h>

namespace tileflow {
using namespace std::chrono_literals;
using Json = nlohmann::json;

void ProducerConsumerLab::notifyAll() {
    timer_.notify_all();
    not_empty_.notify_all();
    not_full_.notify_all();
}

ProducerConsumerLab::~ProducerConsumerLab() {
    {
        std::lock_guard lock(mutex_);
        stopping_ = true;
        notifyAll();
    }
    for (auto& t : threads_) t.join();
}

bool ProducerConsumerLab::start(const std::string& scenario, Json& initial) {
    std::unique_lock lock(mutex_);
    if (running_ || stopping_) return false;
    // The final dequeue occurs only after all other workers have finished.
    for (auto& t : threads_) t.join();
    threads_.clear();
    workers_.clear();
    scenario_ = scenario;
    pairs_ = scenario == "multi" ? 2 : 1;
    total_ = pairs_ == 2 ? 12 : 10;
    ready_ = produced_ = consumed_ = 0;
    last_put_ = last_take_ = -1;
    slots_.fill(0);
    frames_ = Json::array();
    for (const auto* prefix : {"P", "C"})
        for (int i = 1; i <= pairs_; ++i)
            workers_.push_back({prefix + std::to_string(i)});
    ++run_;
    started_ = Clock::now();
    running_ = true;
    try {
        for (int i = 0; i < 2 * pairs_; ++i)
            threads_.emplace_back(&ProducerConsumerLab::work, this, i);
    } catch (...) {
        stopping_ = true;
        lock.unlock();
        for (auto& t : threads_) t.join();
        lock.lock();
        threads_.clear();
        running_ = stopping_ = false;
        throw;
    }
    initial = state();
    return true;
}

Json ProducerConsumerLab::snapshot() {
    std::lock_guard lock(mutex_);
    return state();
}

Json ProducerConsumerLab::state() const {
    return {{"run", run_}, {"scenario", scenario_}, {"running", running_},
            {"capacity", capacity}, {"total", total_}, {"frames", frames_}};
}

// Called under the same lock as the transfer so pointers, counters and slots
// all describe one instant, including wrap-around and wake-ups.
void ProducerConsumerLab::record(const char* event, int index, int item, int slot, int peer) {
    Json workers = Json::array();
    for (const auto& w : workers_)
        workers.push_back({{"name", w.name}, {"tid", w.tid}, {"status", w.status}, {"count", w.transfers}});
    const auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(Clock::now() - started_).count();
    frames_.push_back({{"ms", ms}, {"event", event}, {"workers", std::move(workers)},
                       {"actor", index < 0 ? "" : workers_[index].name},
                       {"peer", peer < 0 ? "" : workers_[peer].name},
                       {"item", item}, {"slot", slot}, {"slots", slots_},
                       {"produced", produced_}, {"consumed", consumed_},
                       {"read", consumed_ % capacity}, {"write", produced_ % capacity}});
}

void ProducerConsumerLab::work(int index) {
    std::unique_lock lock(mutex_);
    if (stopping_) return;
    auto& worker = workers_[index];
    worker.tid = static_cast<int>(::syscall(SYS_gettid));
    if (++ready_ == 2 * pairs_) {
        record("start", -1);
        timer_.notify_all();
    }
    timer_.wait(lock, [&] { return stopping_ || ready_ == 2 * pairs_; });
    if (stopping_) return;

    const bool producer = index < pairs_;
    auto& condition = producer ? not_full_ : not_empty_;
    auto canTransfer = [&] {
        return producer ? produced_ - consumed_ < capacity : produced_ > consumed_;
    };
    // Only pacing varies. Blocking and wake-up are driven by actual occupancy.
    auto delay = producer ? 480ms : 1150ms;
    auto first = producer ? 400ms : 4600ms;
    if (scenario_ == "empty") {
        delay = producer ? 1350ms : 420ms;
        first = producer ? 1950ms : 400ms;
    } else if (scenario_ == "multi") {
        delay = 1600ms;
        first = (producer ? 400ms : 2400ms) + (index % pairs_) * 800ms;
    }
    const int quota = total_ / pairs_;
    while (worker.transfers < quota) {
        if (timer_.wait_for(lock, worker.transfers ? delay : first, [&] { return stopping_; })) return;
        if (!canTransfer()) {
            worker.status = "waiting";
            record(producer ? "full" : "empty", index);
            condition.wait(lock, [&] { return stopping_ || canTransfer(); });
            if (stopping_) return;
            worker.status = "awake";
            record("wake", index, 0, -1, producer ? last_take_ : last_put_);
            // With one worker per side, no competitor can claim the new slot
            // or product during the short presentation interval.
            if (pairs_ == 1 && timer_.wait_for(lock, 520ms, [&] { return stopping_; })) return;
        }

        const int slot = (producer ? produced_ : consumed_) % capacity;
        int item;
        if (producer) {
            item = ++produced_;
            slots_[slot] = item;
            last_put_ = index;
        } else {
            item = slots_[slot];
            slots_[slot] = 0;
            ++consumed_;
            last_take_ = index;
        }
        worker.status = ++worker.transfers == quota ? "done" : "ready";
        record(producer ? "put" : "take", index, item, slot);
        (producer ? not_empty_ : not_full_).notify_one();
        if (consumed_ == total_) running_ = false;
    }
}

} // namespace tileflow
