#include "tileflow/scheduling.hpp"

#include <algorithm>
#include <iostream>
#include <stdexcept>
#include <vector>

using namespace tileflow;

namespace {

void require(bool condition, const char* message) {
    if (!condition) throw std::runtime_error(message);
}

SchedulingCandidate candidate(std::uint64_t id, std::uint64_t order, std::uint64_t work,
                               std::size_t tiles, bool high = false) {
    return {id, order, work, work, tiles, high};
}

SchedulingDecision dispatch(JobSelector& selector, std::vector<SchedulingCandidate>& jobs) {
    const auto decision = selector.select(jobs);
    require(decision.has_value(), "expected queued work");
    const auto found = std::find_if(jobs.begin(), jobs.end(), [&](const auto& job) { return job.id == decision->job; });
    require(found != jobs.end() && found->queued_tiles, "selector chose missing or exhausted job");
    --found->queued_tiles;
    ++found->order;
    // A dispatch is not a successful commit. remaining_work stays unchanged.
    return *decision;
}

void test_fifo_priority_and_ties() {
    auto jobs = std::vector<SchedulingCandidate>{candidate(1, 1, 100, 4), candidate(2, 100, 10, 2, true)};
    JobSelector fifo("fifo"), priority("priority");
    require(fifo.select(jobs)->job == 1, "FIFO ignored global enqueue order");
    require(priority.select(jobs)->job == 2, "priority ignored high-priority backlog");
    jobs = {candidate(3, 100, 8, 2), candidate(2, 50, 8, 2), candidate(1, 1, 8, 2)};
    for (const auto* policy : {"sjf", "srtf", "fifo", "priority", "rr", "mlfq"}) {
        JobSelector selector(policy);
        require(selector.select(jobs)->job == 1, "equal-cost/ready ties must follow earliest enqueue");
    }
    require(!fifo.select({}).has_value(), "empty queue must not dispatch");
    bool rejected = false;
    try { JobSelector invalid("unknown"); } catch (const std::invalid_argument&) { rejected = true; }
    require(rejected, "unknown scheduling policy accepted");
}

void test_sjf_sticky_and_srtf_arrival() {
    auto jobs = std::vector<SchedulingCandidate>{candidate(1, 1, 100, 4), candidate(2, 100, 200, 4)};
    JobSelector sjf("sjf"), srtf("srtf");
    auto first = jobs;
    require(dispatch(sjf, first).job == 1, "SJF did not choose shortest total estimate");
    first.push_back(candidate(3, 200, 1, 1));
    require(dispatch(sjf, first).job == 1, "SJF preempted its selected queued job on a new arrival");
    first[0].queued_tiles = 0;
    require(dispatch(sjf, first).job == 3, "SJF did not release sticky selection when its queue exhausted");
    require(dispatch(srtf, jobs).job == 1, "SRTF initial selection failed");
    jobs.push_back(candidate(3, 200, 1, 1));
    require(dispatch(srtf, jobs).job == 3, "SRTF failed to reconsider a shorter newly arrived job");
    auto remaining = std::vector<SchedulingCandidate>{candidate(1, 1, 100, 1), candidate(2, 100, 200, 5)};
    remaining[0].remaining_work = 30;
    remaining[1].remaining_work = 20;
    JobSelector fresh("srtf");
    const auto decision = dispatch(fresh, remaining);
    require(decision.job == 2 && decision.total_work == 200 && decision.remaining_work == 20,
            "SRTF must use remaining estimated work, including in-flight tiles, not queue length");
    require(remaining[1].remaining_work == 20, "dispatch incorrectly credited successful work");
}

void test_round_robin() {
    auto jobs = std::vector<SchedulingCandidate>{candidate(1, 1, 100, 6), candidate(2, 100, 10, 6, true)};
    JobSelector rr("rr");
    for (const auto expected : {1u, 2u, 1u, 2u, 1u, 2u})
        require(dispatch(rr, jobs).job == expected, "RR must alternate jobs at one tile per turn");
    jobs.push_back(candidate(3, 200, 1000, 3));
    bool served = false;
    for (int i = 0; i < 3; ++i) served = dispatch(rr, jobs).job == 3 || served;
    require(served, "RR did not admit a newly queued job within a round");
}

void test_feedback_quanta_and_new_job() {
    auto jobs = std::vector<SchedulingCandidate>{candidate(1, 1, 100, 30), candidate(2, 100, 100, 30)};
    JobSelector mlfq("mlfq");
    const std::vector<unsigned> expected = {1, 2, 1, 1, 2, 2, 1, 1, 1, 1, 2, 2, 2, 2};
    for (std::size_t index = 0; index < expected.size(); ++index) {
        const auto decision = dispatch(mlfq, jobs);
        require(decision.job == expected[index], "MLFQ same-level quantum rotation failed");
        const auto level = index < 2 ? 0u : index < 6 ? 1u : 2u;
        require(decision.level == level && decision.quantum == (1u << level), "MLFQ recorded wrong level or quota");
    }
    jobs.push_back(candidate(3, 1000, 100, 2));
    const auto arrival = dispatch(mlfq, jobs);
    require(arrival.job == 3 && arrival.level == 0, "new MLFQ job did not enter highest feedback level");
}

void test_feedback_boost_prevents_starvation() {
    auto jobs = std::vector<SchedulingCandidate>{candidate(1, 1, 10000, 100)};
    JobSelector mlfq("mlfq");
    for (int i = 0; i < 3; ++i) dispatch(mlfq, jobs);
    require(mlfq.level(1) == 2, "long job did not descend through feedback levels");
    bool boosted = false;
    for (unsigned arrival = 0; arrival < 18; ++arrival) {
        jobs.push_back(candidate(100 + arrival, 1000 + arrival, 1, 1));
        const auto decision = dispatch(mlfq, jobs);
        if (decision.job == 1) {
            require(decision.boost_epoch > 0 && decision.level == 0,
                    "long waiting job returned without a recorded global boost");
            boosted = true;
            break;
        }
        mlfq.forget(decision.job);
    }
    require(boosted, "a continuous stream of new top-level jobs starved the long job");
}

void test_retry_and_reset() {
    auto jobs = std::vector<SchedulingCandidate>{candidate(1, 1, 25, 1)};
    JobSelector mlfq("mlfq");
    dispatch(mlfq, jobs);
    jobs[0].queued_tiles = 1; // The in-flight tile failed and was requeued.
    const auto retry = dispatch(mlfq, jobs);
    require(retry.level == 1 && retry.remaining_work == 25, "retry lost feedback state or credited a failed result");
    mlfq.reset("mlfq");
    jobs[0].queued_tiles = 1;
    const auto restored = dispatch(mlfq, jobs);
    require(restored.level == 0 && restored.boost_epoch == 0, "recovery/policy reset did not rebuild fresh selector state");
    mlfq.forget(1);
    require(mlfq.level(1) == 0, "completed/failed job retained feedback state");
}

}

int main() {
    try {
        test_fifo_priority_and_ties();
        test_sjf_sticky_and_srtf_arrival();
        test_round_robin();
        test_feedback_quanta_and_new_job();
        test_feedback_boost_prevents_starvation();
        test_retry_and_reset();
        std::cout << "Scheduling selectors passed: priority, FIFO, SJF, SRTF, RR and MLFQ\n";
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
