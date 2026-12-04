#pragma once

#include <algorithm>
#include <array>
#include <cstdint>
#include <cstddef>
#include <deque>
#include <map>
#include <optional>
#include <stdexcept>
#include <string>
#include <vector>
#include <utility>

namespace tileflow {

inline bool scheduling_policy(const std::string& name) {
    return name == "priority" || name == "fifo" || name == "sjf" || name == "srtf" ||
           name == "rr" || name == "mlfq";
}

struct SchedulingCandidate {
    std::uint64_t id, order, total_work, remaining_work;
    std::size_t queued_tiles;
    bool high = false;
};

struct SchedulingDecision {
    std::uint64_t job = 0;
    std::string rule;
    std::uint64_t total_work = 0, remaining_work = 0;
    unsigned level = 0, quantum = 1;
    std::uint64_t boost_epoch = 0;
};

// Pure job selector. A call consumes one queued tile dispatch, not a CPU time
// slice or successful result. Work estimates include in-flight, uncommitted
// tiles. The caller removes one tile and commits completion separately.
class JobSelector {
public:
    explicit JobSelector(std::string policy = "priority") { reset(std::move(policy)); }

    void reset(std::string policy) {
        if (!scheduling_policy(policy)) throw std::invalid_argument("unsupported scheduling policy");
        policy_ = std::move(policy);
        sticky_.reset();
        round_.clear();
        for (auto& queue : levels_) queue.clear();
        feedback_.clear();
        dispatches_ = boost_epoch_ = 0;
    }

    unsigned level(std::uint64_t id) const {
        const auto found = feedback_.find(id);
        return found == feedback_.end() ? 0 : found->second.level;
    }

    void forget(std::uint64_t id) {
        if (sticky_ == id) sticky_.reset();
        erase(round_, id);
        for (auto& queue : levels_) erase(queue, id);
        feedback_.erase(id);
    }

    std::optional<SchedulingDecision> select(std::vector<SchedulingCandidate> candidates) {
        candidates.erase(std::remove_if(candidates.begin(), candidates.end(),
            [](const auto& job) { return !job.queued_tiles; }), candidates.end());
        if (candidates.empty()) return {};
        std::sort(candidates.begin(), candidates.end(), [](const auto& a, const auto& b) {
            return a.order != b.order ? a.order < b.order : a.id < b.id;
        });
        const auto find = [&](std::uint64_t id) -> const SchedulingCandidate* {
            const auto it = std::find_if(candidates.begin(), candidates.end(),
                                        [id](const auto& job) { return job.id == id; });
            return it == candidates.end() ? nullptr : &*it;
        };
        const SchedulingCandidate* chosen = &candidates.front();
        unsigned chosen_level = 0, quantum = 1;
        if (policy_ == "priority") {
            const auto high = std::find_if(candidates.begin(), candidates.end(), [](const auto& job) { return job.high; });
            if (high != candidates.end()) chosen = &*high;
        } else if (policy_ == "sjf" || policy_ == "srtf") {
            const auto current = sticky_ ? find(*sticky_) : nullptr;
            if (policy_ == "sjf" && current) chosen = current;
            else {
                chosen = &*std::min_element(candidates.begin(), candidates.end(), [&](const auto& a, const auto& b) {
                    const auto first = policy_ == "sjf" ? a.total_work : a.remaining_work;
                    const auto second = policy_ == "sjf" ? b.total_work : b.remaining_work;
                    return first < second; // Input order breaks equal-cost ties.
                });
            }
            if (policy_ == "sjf") sticky_ = chosen->id;
        } else if (policy_ == "rr") {
            sync_queue(round_, candidates, find);
            chosen = find(round_.front());
            round_.pop_front();
            if (chosen->queued_tiles > 1) round_.push_back(chosen->id);
        } else if (policy_ == "mlfq") {
            for (auto& entry : feedback_) if (!find(entry.first)) entry.second.ready = false;
            for (auto& queue : levels_)
                queue.erase(std::remove_if(queue.begin(), queue.end(), [&](auto id) { return !find(id); }), queue.end());
            for (const auto& job : candidates) {
                auto& state = feedback_[job.id];
                if (!state.ready) {
                    state.ready = true;
                    state.wait_since = dispatches_;
                }
                auto& queue = levels_[state.level];
                if (std::find(queue.begin(), queue.end(), job.id) == queue.end()) queue.push_back(job.id);
            }
            const bool boost = std::any_of(candidates.begin(), candidates.end(), [&](const auto& job) {
                return dispatches_ - feedback_.at(job.id).wait_since >= 16;
            });
            if (boost) {
                ++boost_epoch_;
                for (auto& queue : levels_) queue.clear();
                auto waiting = candidates;
                std::stable_sort(waiting.begin(), waiting.end(), [&](const auto& a, const auto& b) {
                    return feedback_.at(a.id).wait_since < feedback_.at(b.id).wait_since;
                });
                for (auto& entry : feedback_) { entry.second.level = 0; entry.second.used = 0; }
                for (const auto& job : waiting) {
                    feedback_[job.id].wait_since = dispatches_;
                    levels_[0].push_back(job.id);
                }
            }
            while (levels_[chosen_level].empty()) ++chosen_level;
            auto& queue = levels_[chosen_level];
            chosen = find(queue.front());
            quantum = 1u << chosen_level;
            auto& state = feedback_.at(chosen->id);
            ++dispatches_;
            state.wait_since = dispatches_;
            ++state.used;
            if (state.used == quantum || chosen->queued_tiles == 1) {
                queue.pop_front();
                if (state.used == quantum) {
                    state.used = 0;
                    state.level = std::min(2u, state.level + 1);
                }
                state.ready = chosen->queued_tiles > 1;
                if (state.ready) levels_[state.level].push_back(chosen->id);
            }
        }
        return SchedulingDecision{chosen->id, policy_, chosen->total_work, chosen->remaining_work,
                                  chosen_level, quantum, policy_ == "mlfq" ? boost_epoch_ : 0};
    }

private:
    struct Feedback { unsigned level = 0, used = 0; std::uint64_t wait_since = 0; bool ready = false; };
    std::string policy_;
    std::optional<std::uint64_t> sticky_;
    std::deque<std::uint64_t> round_;
    std::array<std::deque<std::uint64_t>, 3> levels_;
    std::map<std::uint64_t, Feedback> feedback_;
    std::uint64_t dispatches_ = 0, boost_epoch_ = 0;

    static void erase(std::deque<std::uint64_t>& queue, std::uint64_t id) {
        queue.erase(std::remove(queue.begin(), queue.end(), id), queue.end());
    }

    template<class Find>
    static void sync_queue(std::deque<std::uint64_t>& queue,
                           const std::vector<SchedulingCandidate>& candidates, const Find& find) {
        queue.erase(std::remove_if(queue.begin(), queue.end(), [&](auto id) { return !find(id); }), queue.end());
        for (const auto& job : candidates)
            if (std::find(queue.begin(), queue.end(), job.id) == queue.end()) queue.push_back(job.id);
    }
};

}
