#include "storage_cli.hpp"
#include "tileflow/disk.hpp"

#include <algorithm>
#include <array>
#include <cerrno>
#include <cstdlib>
#include <sstream>
#include <stdexcept>
#include <system_error>
#include <unistd.h>

namespace tileflow {
namespace {

struct CacheWorkload {
    std::string scenario, title, description;
    unsigned working_set, default_capacity;
    std::vector<unsigned> trace, capacities;
};

CacheWorkload workload(const std::string& scenario) {
    if (scenario == "lesson") return {scenario, "谁会被换掉？", "读完 A、B、C 后再读 A，接着放入 D。",
        4, 3, {0, 1, 2, 0, 3, 1}, {3}};
    if (scenario == "focus") {
        CacheWorkload value{scenario, "放大查看细节", "先看中心 12 块。每次查看 10 个新块，再沿原路返回中心。",
            62, 16, {}, {16, 24}};
        for (unsigned i = 0; i < 12; ++i) value.trace.push_back(i);
        for (unsigned round = 0; round < 5; ++round) {
            for (unsigned i = 0; i < 10; ++i) value.trace.push_back(12 + round * 10 + i);
            for (unsigned i = 0; i < 12; ++i) value.trace.push_back(round % 2 ? i : 11 - i);
        }
        return value;
    }
    if (scenario == "album") {
        CacheWorkload value{scenario, "来回翻相册", "按顺序浏览 36 张缩略图，翻到末尾再往回翻，共两个来回。",
            36, 20, {0}, {20, 32}};
        for (unsigned round = 0; round < 2; ++round) {
            for (unsigned i = 1; i < value.working_set; ++i) value.trace.push_back(i);
            for (unsigned i = value.working_set - 1; i > 0; --i) value.trace.push_back(i - 1);
        }
        return value;
    }
    if (scenario == "switching") {
        CacheWorkload value{scenario, "两张图来回切换", "两张图各占 16 块。每看完一张，再回看后 8 块，然后换图。",
            32, 24, {}, {24, 32}};
        for (unsigned round = 0; round < 3; ++round) {
            for (const unsigned base : {0U, 16U}) {
                for (unsigned i = 0; i < 16; ++i) value.trace.push_back(base + i);
                for (unsigned i = 16; i > 8; --i) value.trace.push_back(base + i - 1);
            }
        }
        return value;
    }
    if (scenario == "classic") return {scenario, "经典四块访问", "四个逻辑块的短序列，适合第一次理解命中与淘汰。",
        4, 2, {0, 1, 0, 1, 2, 0, 3, 0, 1, 0, 1, 2}, {0, 1, 2, 4}};
    if (scenario == "locality") {
        CacheWorkload value{scenario, "分阶段热点与局部性", "24 个逻辑块、96 次真实读取；热点切换后再访问早期数据，比较不同容量保留热点的效果。",
            24, 8, {}, {0, 2, 4, 8, 12, 16}};
        for (const unsigned base : {0U, 8U}) {
            for (unsigned round = 0; round < 2; ++round)
                for (unsigned i = 0; i < 8; ++i) value.trace.push_back(base + i);
            for (unsigned round = 0; round < 4; ++round)
                for (unsigned i = 0; i < 4; ++i) value.trace.push_back(base + i);
        }
        for (unsigned i = 16; i < 24; ++i) value.trace.push_back(i);
        for (unsigned round = 0; round < 3; ++round)
            for (const unsigned i : {0U, 1U, 2U, 3U, 8U, 9U, 10U, 11U}) value.trace.push_back(i);
        return value;
    }
    if (scenario == "scan") {
        CacheWorkload value{scenario, "32 块顺序扫描", "32 个逻辑块循环扫描四轮；比较小于工作集的容量与能容纳全部数据的 32 块缓存。",
            32, 16, {}, {0, 4, 8, 16, 24, 32}};
        for (unsigned round = 0; round < 4; ++round)
            for (unsigned i = 0; i < 32; ++i) value.trace.push_back(i);
        return value;
    }
    if (scenario == "thrash") {
        CacheWorkload value{scenario, "常用数据与顺序读取", "先反复读取 6 个常用块，再读其余 11 块，共 4 轮、116 次访问；比较 16 格和 17 格缓存保留数据的效果。",
            17, 16, {}, {0, 4, 8, 16, 17, 24}};
        for (unsigned round = 0; round < 4; ++round) {
            for (unsigned reuse = 0; reuse < 3; ++reuse)
                for (unsigned i = 0; i < 6; ++i) value.trace.push_back(i);
            for (unsigned i = 6; i < 17; ++i) value.trace.push_back(i);
        }
        return value;
    }
    throw std::invalid_argument("Unknown cache scenario");
}

} // namespace

std::string cache_benchmark_json() {
    return cache_benchmark_json("classic");
}

std::string cache_benchmark_json(const std::string& scenario, const std::vector<unsigned>& capacities) {
    auto measured = workload(scenario);
    if (!capacities.empty()) measured.capacities = capacities;
    if (measured.capacities.size() > 8 || std::any_of(measured.capacities.begin(), measured.capacities.end(),
            [](unsigned count) { return count > 32; })) throw std::invalid_argument("Invalid cache capacities");
    auto unique = measured.capacities;
    std::sort(unique.begin(), unique.end());
    if (std::adjacent_find(unique.begin(), unique.end()) != unique.end())
        throw std::invalid_argument("Cache capacities must be distinct");
    if (std::find(measured.capacities.begin(), measured.capacities.end(), measured.default_capacity) == measured.capacities.end())
        measured.default_capacity = measured.capacities.front();
    char name[] = "/tmp/tileflow-cache-XXXXXX";
    const int fd = ::mkstemp(name);
    if (fd < 0) throw std::system_error(errno, std::generic_category(), "create benchmark disk");
    ::close(fd);
    struct Cleanup {
        const char* name;
        ~Cleanup() {
            ::unlink(name);
            ::unlink((std::string(name) + ".tileflow-journal").c_str());
        }
    } cleanup{name};
    std::vector<std::string> paths;
    for (unsigned i = 0; i < measured.working_set; ++i)
        paths.push_back(scenario == "classic" ? std::string("/") + static_cast<char>('A' + i)
                                             : "/block-" + std::to_string(i));
    const auto& trace = measured.trace;
    std::vector<std::uint32_t> physical(paths.size());
    {
        Disk disk(name, 1024 * 1024);
        for (unsigned i = 0; i < paths.size(); ++i)
            disk.put(paths[i], Bytes(4096, static_cast<std::uint8_t>(i + 1)));
        for (unsigned i = 0; i < paths.size(); ++i) {
            const auto view = disk.inspect(paths[i]);
            if (view.file_blocks != 1 || view.pointers.size() != 1)
                throw std::runtime_error("cache benchmark requires single-block files");
            physical[i] = view.pointers.front();
        }
    }
    // Mapping and set differences describe observed cache state; this code does
    // not maintain its own replacement policy or decide which block to evict.
    const auto logical = [&](std::uint32_t block) {
        const auto found = std::find(physical.begin(), physical.end(), block);
        if (found == physical.end()) throw std::runtime_error("unknown benchmark cache block");
        return static_cast<unsigned>(found - physical.begin());
    };
    const auto write_order = [&](std::ostream& output, const DiskCacheSnapshot& snapshot) {
        output << '[';
        for (std::size_t i = 0; i < snapshot.blocks_mru_to_lru.size(); ++i)
            output << (i ? "," : "") << logical(snapshot.blocks_mru_to_lru[i]);
        output << ']';
    };
    std::ostringstream result;
    result << "{\"experiment\":\"disk-cache\",\"real_reads\":true,\"block_bytes\":4096,\"scenario\":\"" << scenario
           << "\",\"title\":\"" << measured.title << "\",\"description\":\"" << measured.description
           << "\",\"working_set\":" << measured.working_set << ",\"default_capacity\":" << measured.default_capacity
           << ",\"capacities\":[";
    for (std::size_t i = 0; i < measured.capacities.size(); ++i)
        result << (i ? "," : "") << measured.capacities[i];
    result << "],\"trace\":[";
    for (std::size_t i = 0; i < trace.size(); ++i)
        result << (i ? "," : "") << trace[i];
    result << "],\"logical_blocks\":[";
    for (unsigned i = 0; i < paths.size(); ++i)
        result << (i ? "," : "") << "{\"id\":" << i << ",\"path\":\"" << paths[i]
               << "\",\"physical_block\":" << physical[i] << '}';
    result << "],\"trials\":[";
    bool first_trial = true;
    for (const unsigned capacity : measured.capacities) {
        Disk disk(name, 0, capacity);
        std::ostringstream steps;
        std::size_t index = 0;
        for (const auto file : trace) {
            const auto before = disk.cacheSnapshot();
            if (disk.read(paths[file]) != Bytes(4096, static_cast<std::uint8_t>(file + 1)))
                throw std::runtime_error("cache benchmark payload mismatch");
            const auto after = disk.cacheSnapshot();
            const auto hit_delta = after.hits - before.hits;
            const auto miss_delta = after.misses - before.misses;
            if (hit_delta + miss_delta != 1 || hit_delta > 1 || miss_delta > 1)
                throw std::runtime_error("cache benchmark did not observe exactly one payload read");
            std::vector<std::uint32_t> removed;
            for (const auto block : before.blocks_mru_to_lru) {
                if (std::find(after.blocks_mru_to_lru.begin(), after.blocks_mru_to_lru.end(), block) ==
                        after.blocks_mru_to_lru.end()) removed.push_back(block);
            }
            if (removed.size() > 1 || (!capacity && !removed.empty()))
                throw std::runtime_error("cache benchmark observed invalid single-read eviction");
            if (index) steps << ',';
            ++index;
            steps << "{\"index\":" << index << ",\"request\":" << file
                  << ",\"physical_block\":" << physical[file] << ",\"hit\":" << (hit_delta ? "true" : "false")
                  << ",\"evicted\":";
            if (removed.empty()) steps << "null";
            else steps << logical(removed.front());
            steps << ",\"before\":";
            write_order(steps, before);
            steps << ",\"after\":";
            write_order(steps, after);
            steps << ",\"hits\":" << after.hits << ",\"misses\":" << after.misses << '}';
        }
        const auto s = disk.stats();
        result << (first_trial ? "" : ",") << "{\"capacity\":" << capacity
               << ",\"hits\":" << s.cache_hits << ",\"misses\":" << s.cache_misses
               << ",\"steps\":[" << steps.str() << "]}";
        first_trial = false;
    }
    result << "]}";
    return result.str();
}

} // namespace tileflow
