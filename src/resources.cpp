#include "resources.hpp"
#include <chrono>
#include <fstream>
#include <map>
#include <mutex>
#include <sstream>
#include <sys/statvfs.h>
#include <unistd.h>

namespace tileflow {
namespace {
using Json = nlohmann::json;
using Count = std::uint64_t;
using Clock = std::chrono::steady_clock;

struct Cpu {
    Count total = 0, idle = 0;
};

Cpu host_cpu() {
    std::ifstream input("/proc/stat");
    std::string label;
    Count user, nice, kernel, idle, wait, irq, soft, steal;
    if (!(input >> label >> user >> nice >> kernel >> idle >> wait >> irq >> soft >> steal)
        || label != "cpu") return {};
    return {user + nice + kernel + idle + wait + irq + soft + steal, idle + wait};
}

Json memory() {
    std::ifstream input("/proc/meminfo");
    std::string line, key;
    Count total = 0, available = 0, value;
    bool found = false;
    while (std::getline(input, line)) {
        std::istringstream row(line);
        if (!(row >> key >> value)) continue;
        if (key == "MemTotal:") total = value;
        if (key == "MemAvailable:") { available = value; found = true; }
    }
    if (!found || !total || available > total) return nullptr;
    return {{"total", total * 1024}, {"used", (total - available) * 1024}};
}

struct Process {
    Count ticks = 0, started = 0, resident = 0;
    Count minflt = 0, majflt = 0;
};

bool read_process(int pid, int main_pid, Process& result) {
    std::ifstream file("/proc/" + std::to_string(pid) + "/stat");
    std::string line, word;
    // comm (field 2) can contain spaces, closing parentheses and even newlines.
    if (!std::getline(file, line, '\0')) return false;
    const auto end = line.rfind(')');
    if (end == std::string::npos) return false;
    std::istringstream fields(line.substr(end + 1));
    int parent;
    if (!(fields >> word >> parent) || (pid != main_pid && parent != main_pid)) return false;
    for (int i = 5; i <= 9; ++i) fields >> word;
    // Per-process totals (10, 12), excluding the waited-for children's counts (11, 13).
    fields >> result.minflt >> word >> result.majflt >> word;
    Count user, kernel;
    fields >> user >> kernel;
    for (int i = 16; i <= 21; ++i) fields >> word;
    if (!(fields >> result.started >> word >> result.resident)) return false;
    result.ticks = user + kernel;
    return true;
}
}

// One shared sampling window per server, independent of the number of tabs.
// Never sleep or read /proc under the scheduler mutex.
Json resource_sample(const std::string& image, const Json& workers) {
    static std::mutex mutex;
    static Clock::time_point last;
    static Cpu previous;
    static std::map<int, Process> processes;
    static Json sample;
    std::lock_guard guard(mutex);
    const auto now = Clock::now();
    if (!sample.is_null() && now - last < std::chrono::seconds(1)) return sample;
    const double seconds = std::chrono::duration<double>(now - last).count();
    const auto cpu = host_cpu();
    Json usage = nullptr, disk = nullptr, rows = Json::array();
    if (previous.total && cpu.total > previous.total && cpu.idle >= previous.idle &&
        cpu.idle - previous.idle <= cpu.total - previous.total)
        usage = 100.0 * (1.0 - double(cpu.idle - previous.idle) / (cpu.total - previous.total));
    struct statvfs info{};
    if (::statvfs(image.c_str(), &info) == 0 && info.f_blocks && info.f_frsize)
        disk = {{"total", Count(info.f_blocks) * info.f_frsize},
                {"used", Count(info.f_blocks - info.f_bfree) * info.f_frsize}};
    const long rate = sysconf(_SC_CLK_TCK), page = sysconf(_SC_PAGESIZE);
    const int main_pid = ::getpid();
    std::map<int, Process> next;
    auto collect = [&](int pid) {
        Process p;
        if (pid <= 0 || !read_process(pid, main_pid, p)) return;
        next[pid] = p;
        Json row = {{"pid", pid}, {"cpu", nullptr}, {"rss", nullptr},
                    {"minflt", p.minflt}, {"majflt", p.majflt}};
        if (page > 0) row["rss"] = p.resident * page;
        const auto old = processes.find(pid);
        if (rate > 0 && old != processes.end() && old->second.started == p.started &&
            p.ticks >= old->second.ticks)
            row["cpu"] = 100.0 * (p.ticks - old->second.ticks) / rate / seconds;
        rows.push_back(std::move(row));
    };
    collect(main_pid);
    for (const auto& w : workers) collect(w.at("pid").get<int>());
    sample = {{"sample_ms", std::chrono::duration_cast<std::chrono::milliseconds>(now.time_since_epoch()).count()},
              {"cpu", usage}, {"cores", sysconf(_SC_NPROCESSORS_ONLN)}, {"memory", memory()},
              {"disk", disk}, {"processes", std::move(rows)}};
    previous = cpu; processes = std::move(next); last = now;
    return sample;
}
}
