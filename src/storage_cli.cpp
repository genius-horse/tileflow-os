#include "storage_cli.hpp"
#include "tileflow/disk.hpp"

#include <array>
#include <cerrno>
#include <cstdlib>
#include <sstream>
#include <stdexcept>
#include <system_error>
#include <unistd.h>

namespace tileflow {

std::string cache_benchmark_json() {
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
    const std::array<std::string, 4> paths{"/A", "/B", "/C", "/D"};
    const std::array<unsigned, 12> trace{0, 1, 0, 1, 2, 0, 3, 0, 1, 0, 1, 2};
    {
        Disk disk(name, 1024 * 1024);
        for (unsigned i = 0; i < paths.size(); ++i)
            disk.put(paths[i], Bytes(4096, static_cast<std::uint8_t>(i + 1)));
    }
    std::ostringstream result;
    result << "{\"block_bytes\":4096,\"trace\":[";
    for (std::size_t i = 0; i < trace.size(); ++i)
        result << (i ? "," : "") << trace[i];
    result << "],\"trials\":[";
    for (const unsigned capacity : {0U, 1U, 2U, 4U}) {
        Disk disk(name, 0, capacity);
        for (const auto file : trace) {
            if (disk.read(paths[file]) != Bytes(4096, static_cast<std::uint8_t>(file + 1)))
                throw std::runtime_error("cache benchmark payload mismatch");
        }
        const auto s = disk.stats();
        result << (capacity ? "," : "") << "{\"capacity\":" << capacity
               << ",\"hits\":" << s.cache_hits << ",\"misses\":" << s.cache_misses << '}';
    }
    result << "]}";
    return result.str();
}

} // namespace tileflow
