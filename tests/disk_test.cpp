#include "tileflow/disk.hpp"

#include <algorithm>
#include <cerrno>
#include <cstdlib>
#include <csignal>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <system_error>

#include <unistd.h>
#include <sys/wait.h>

#ifdef TILEFLOW_DISK_TESTING
static const char* crash_phase = nullptr;
extern "C" void tileflow_disk_test_phase(const char* phase) {
    if (crash_phase && std::strcmp(phase, crash_phase) == 0) ::kill(::getpid(), SIGKILL);
}
#endif

namespace {

using tileflow::Bytes;
using tileflow::Disk;
using tileflow::DiskStats;

constexpr std::size_t block_size = 4096;

class TempImage {
public:
    TempImage() {
        char name[] = "/tmp/tileflow-disk-test-XXXXXX";
        const auto fd = ::mkstemp(name);
        if (fd < 0) {
            throw std::system_error(errno, std::generic_category(), "create test image");
        }
        ::close(fd);
        path = name;
    }

    ~TempImage() {
        ::unlink(path.c_str());
        ::unlink((path + ".tileflow-journal").c_str());
    }

    std::string path;
};

void require(bool condition, const char* message) {
    if (!condition) {
        throw std::runtime_error(message);
    }
}

template <typename Operation>
void expectError(std::errc code, Operation operation) {
    try {
        operation();
    } catch (const std::system_error& error) {
        if (error.code() == code) {
            return;
        }
        throw;
    }
    throw std::runtime_error("operation unexpectedly succeeded");
}

bool sameStats(DiskStats left, DiskStats right) {
    return left.total_blocks == right.total_blocks && left.free_blocks == right.free_blocks &&
           left.total_inodes == right.total_inodes && left.free_inodes == right.free_inodes;
}

void persistenceAndRecycling() {
    TempImage image;
    constexpr std::size_t capacity = 72 * 1024 * 1024 + 7;
    Bytes large(64 * 1024 * 1024 + 37);
    for (std::size_t i = 0; i < large.size(); ++i) {
        large[i] = static_cast<std::uint8_t>(i ^ (i >> 12U) ^ (i >> 22U));
    }
    const std::string longest(255, 'n');
    std::vector<std::string> expected_names{longest};
    DiskStats baseline{};
    DiskStats populated{};
    {
        Disk disk(image.path, capacity);
        baseline = disk.stats();
        disk.mkdir("/job");
        disk.mkdir("/job/tiles");
        disk.mkdir("/job/tiles");
        disk.put("/job/raw", large);
        const auto mapped = disk.inspect("/job/raw", 0, true, true);
        const auto preview = disk.inspect("/job/raw");
        require(preview.pointers.size() == 32 && mapped.pointers.size() == 16385 &&
                std::equal(preview.pointers.begin(), preview.pointers.end(), mapped.pointers.begin()),
                "incomplete full mapping or changed preview");
        require(mapped.index_blocks.size() == 17 &&
                mapped.pointers.size() + mapped.index_blocks.size() == disk.treeBlocks("/job/raw"),
                "incorrect single or double indirect allocation count");
        auto ids = mapped.pointers;
        ids.insert(ids.end(), mapped.index_blocks.begin(), mapped.index_blocks.end());
        std::sort(ids.begin(), ids.end());
        require(std::adjacent_find(ids.begin(), ids.end()) == ids.end(), "repeated physical address");
        for (const auto id : ids)
            require(id >= mapped.data_start && id < mapped.blocks &&
                    (mapped.bitmap.at(id / 8) & (1U << (id % 8))), "mapped block not allocated");
        disk.put("/job/tiles/" + longest, {1, 0, 255});
        for (int i = 0; i < 384; ++i) {
            auto name = "tile-" + std::to_string(i);
            disk.put("/job/tiles/" + name, {static_cast<std::uint8_t>(i), 0});
            expected_names.push_back(std::move(name));
        }
        std::sort(expected_names.begin(), expected_names.end());
        require(std::filesystem::file_size(image.path) == capacity, "disk image size changed");
        expectError(std::errc::directory_not_empty, [&] { disk.remove("/job"); });
        expectError(std::errc::resource_unavailable_try_again, [&] { Disk duplicate(image.path, 0); });
        populated = disk.stats();
    }
    {
        Disk disk(image.path, block_size);
        require(sameStats(disk.stats(), populated), "reopened bitmap or inode statistics differ");
        require(disk.read("/job/raw") == large, "indirect file bytes did not survive reopening");
        require(disk.read("//job/tiles//" + longest) == Bytes({1, 0, 255}), "invalid binary bytes");
        require(disk.list("/job/tiles") == expected_names, "directory entries did not survive reopening");
        require(!disk.exists("/job/raw/absent"), "nested entry under a file exists");
        for (const auto& name : expected_names) {
            disk.remove("/job/tiles/" + name);
        }
        disk.remove("/job/tiles");
        disk.remove("/job/raw");
        disk.remove("/job");
        require(sameStats(disk.stats(), baseline), "deletion leaked a block or inode");
    }
    {
        Disk disk(image.path, 0);
        require(disk.list("/").empty(), "persistent root retained deleted entries");
        require(sameStats(disk.stats(), baseline), "reopened disk lost recycled space");
    }
}

void blockExhaustion() {
    TempImage image;
    Disk disk(image.path, 12 * block_size);
    disk.mkdir("/in");
    const Bytes original{0, 100, 255};
    disk.put("/in/original", original);
    disk.put("/in/filler", Bytes((disk.stats().free_blocks - 1) * block_size, 10));
    for (int i = 0; i < 13; ++i) {
        disk.put("/in/empty-" + std::to_string(i), {});
    }
    const auto full = disk.stats();
    require(disk.list("/in").size() == 15 && full.free_blocks == 1, "invalid exhaustion setup");
    expectError(std::errc::no_space_on_device, [&] { disk.put("/in/original", Bytes(2 * block_size, 7)); });
    expectError(std::errc::no_space_on_device, [&] { disk.put("/in/new", {7}); });
    require(disk.read("/in/original") == original, "failed replacement damaged the existing file");
    require(!disk.exists("/in/new"), "failed creation left a directory entry");
    require(sameStats(disk.stats(), full), "failed write reserved disk space");
    disk.remove("/in/filler");
    const Bytes replacement(2 * block_size, 7);
    disk.put("/in/original", replacement);
    require(disk.read("/in/original") == replacement, "freed blocks could not be reused");
}

void inodeExhaustion() {
    TempImage image;
    Disk disk(image.path, 16 * block_size);
    const auto inodes = disk.stats().free_inodes;
    for (std::size_t i = 0; i < inodes; ++i) {
        disk.put("/empty-" + std::to_string(i), {});
    }
    const auto full = disk.stats();
    require(full.free_inodes == 0 && full.free_blocks > 0, "invalid inode exhaustion setup");
    expectError(std::errc::no_space_on_device, [&] { disk.mkdir("/new"); });
    require(sameStats(disk.stats(), full), "failed inode allocation changed disk stats");
    disk.remove("/empty-0");
    disk.mkdir("/new");
    require(disk.read("/empty-1").empty(), "zero-byte file changed after inode reuse");
    require(disk.exists("/new"), "freed inode could not be reused");
}

void cacheCoherence() {
    TempImage image;
    Disk disk(image.path, 128 * block_size, 2);
    for (std::uint8_t i = 0; i < 3; ++i) disk.put("/" + std::to_string(i), {i});
    for (int index : {0, 1, 0, 2, 0, 1}) {
        require(disk.read("/" + std::to_string(index)) == Bytes({static_cast<std::uint8_t>(index)}),
                "incorrect cached bytes");
    }
    const auto s = disk.stats();
    require(s.cache_capacity == 2 && s.cache_hits == 2 && s.cache_misses == 4,
            "LRU did not evict the least recently used payload");
    disk.put("/0", {99});
    disk.remove("/1");
    disk.put("/new", {111});
    require(disk.read("/new") == Bytes({111}) && disk.read("/0") == Bytes({99}),
            "stale data after block reuse or replacement");
    TempImage disabled;
    Disk bypass(disabled.path, 64 * block_size, 0);
    bypass.put("/p", Bytes(block_size + 2, 4));
    bypass.read("/p");
    bypass.read("/p");
    require(bypass.stats().cache_hits == 0 && bypass.stats().cache_misses == 4, "cache bypass failed");
}

void cacheSnapshots() {
    TempImage image;
    Disk disk(image.path, 128 * block_size, 2);
    disk.put("/A", Bytes(block_size, 11));
    disk.put("/B", Bytes(block_size, 22));
    disk.put("/C", Bytes(block_size, 33));
    const auto a = disk.inspect("/A").pointers.front();
    const auto b = disk.inspect("/B").pointers.front();
    const auto c = disk.inspect("/C").pointers.front();
    require(a != b && a != c && b != c, "test files alias a physical block");
    auto initial = disk.cacheSnapshot();
    require(initial.capacity == 2 && initial.hits == 0 && initial.misses == 0 &&
            initial.blocks_mru_to_lru.empty(), "inspection warmed the payload cache");
    require(disk.read("/A") == Bytes(block_size, 11), "first payload read failed");
    require(disk.read("/B") == Bytes(block_size, 22), "second payload read failed");
    auto observed = disk.cacheSnapshot();
    require(observed.blocks_mru_to_lru == std::vector<std::uint32_t>({b, a}) &&
            observed.hits == 0 && observed.misses == 2, "actual miss order was not observed");
    observed.blocks_mru_to_lru.clear();
    observed = disk.cacheSnapshot();
    require(observed.blocks_mru_to_lru == std::vector<std::uint32_t>({b, a}) &&
            observed.hits == 0 && observed.misses == 2, "snapshot mutated cache state or counters");
    require(disk.read("/A") == Bytes(block_size, 11), "cached payload changed");
    observed = disk.cacheSnapshot();
    require(observed.blocks_mru_to_lru == std::vector<std::uint32_t>({a, b}) &&
            observed.hits == 1 && observed.misses == 2, "hit was not moved to actual MRU");
    disk.read("/C");
    observed = disk.cacheSnapshot();
    require(observed.blocks_mru_to_lru == std::vector<std::uint32_t>({c, a}) &&
            observed.hits == 1 && observed.misses == 3, "real LRU block B was not evicted");
    require(disk.read("/B") == Bytes(block_size, 22), "evicted block read returned stale bytes");
    observed = disk.cacheSnapshot();
    require(observed.blocks_mru_to_lru == std::vector<std::uint32_t>({b, c}) &&
            observed.hits == 1 && observed.misses == 4, "evicted B did not produce a physical miss");
    disk.remove("/C");
    observed = disk.cacheSnapshot();
    require(observed.blocks_mru_to_lru == std::vector<std::uint32_t>({b}) &&
            observed.hits == 1 && observed.misses == 4, "freed block remains in observed cache");
    const auto stats = disk.stats();
    require(stats.cache_hits == observed.hits && stats.cache_misses == observed.misses,
            "cache snapshot and published counters disagree");

    TempImage disabled;
    Disk bypass(disabled.path, 64 * block_size, 0);
    bypass.put("/A", Bytes(block_size, 44));
    for (std::uint64_t reads = 1; reads <= 2; ++reads) {
        require(bypass.read("/A") == Bytes(block_size, 44), "disabled cache payload differs");
        const auto state = bypass.cacheSnapshot();
        require(state.capacity == 0 && state.blocks_mru_to_lru.empty() && state.hits == 0 &&
                state.misses == reads, "disabled cache observation invented a resident block or hit");
    }
}

void backupRestore() {
    TempImage source, backup, restored, invalid;
    ::unlink(backup.path.c_str());
    ::unlink(restored.path.c_str());
    Bytes data(19 * block_size + 23, 37);
    DiskStats before{};
    {
        Disk disk(source.path, 512 * block_size + 11);
        disk.mkdir("/work");
        disk.put("/work/p", data);
        before = disk.stats();
        expectError(std::errc::resource_unavailable_try_again,
                    [&] { Disk::copyImage(source.path, backup.path); });
        require(!std::filesystem::exists(backup.path), "busy backup created a destination");
    }
    expectError(std::errc::no_such_file_or_directory,
                [&] { Disk::copyImage(backup.path, restored.path); });
    expectError(std::errc::invalid_argument, [&] { Disk::copyImage(invalid.path, backup.path); });
    expectError(std::errc::invalid_argument,
                [&] { Disk::copyImage(source.path, source.path + ".tileflow-journal"); });
    Disk::copyImage(source.path, backup.path);
    Disk::copyImage(backup.path, restored.path);
    expectError(std::errc::file_exists, [&] { Disk::copyImage(source.path, restored.path); });
    require(std::filesystem::file_size(restored.path) == std::filesystem::file_size(source.path),
            "copy changed image geometry");
    std::ifstream original(source.path, std::ios::binary), copy(restored.path, std::ios::binary);
    require(std::equal(std::istreambuf_iterator<char>(original), {}, std::istreambuf_iterator<char>(copy)),
            "round-trip image bytes changed");
    Disk disk(restored.path, 0);
    require(sameStats(before, disk.stats()) && disk.read("/work/p") == data, "restored file contents differ");
    disk.remove("/work/p");
    Disk pristine(backup.path, 0);
    require(pristine.exists("/work/p"), "restored disk aliases backup");
}

#ifdef TILEFLOW_DISK_TESTING
template <typename Operation>
void killAt(const char* phase, Operation operation) {
    const auto child = ::fork();
    if (child < 0) throw std::system_error(errno, std::generic_category(), "fork test process");
    if (child == 0) {
        crash_phase = phase;
        try { operation(); } catch (...) { ::_exit(2); }
        ::_exit(3);
    }
    int status = 0;
    if (::waitpid(child, &status, 0) != child) throw std::runtime_error("waitpid failed");
    require(WIFSIGNALED(status) && WTERMSIG(status) == SIGKILL, "transaction never reached crash phase");
}

void growthAndAtomicRemoval() {
    TempImage small, large;
    ::unlink(large.path.c_str());
    const Bytes payload(1041 * block_size + 11, 74);
    std::uint32_t identity;
    {
        Disk disk(small.path, 2048 * block_size);
        disk.mkdir("/jobs");
        for (int i = 1; i <= 18; ++i) disk.mkdir("/jobs/" + std::to_string(i));
        disk.mkdir("/jobs/1/tiles");
        disk.put("/jobs/1/tiles/0", payload);
        disk.put("/jobs/18/result", {71});
        identity = disk.inspect("/jobs/1/tiles/0").target.inode;
        require(disk.treeBlocks("/jobs/1") == 1042 + 3 + 2, "indirect block accounting");
    }
    expectError(std::errc::invalid_argument, [&] { Disk::copyImage(small.path, large.path, 1024 * block_size); });
    Disk::copyImage(small.path, large.path, 4096 * block_size);
    expectError(std::errc::file_exists, [&] { Disk::copyImage(small.path, large.path, 8192 * block_size); });
    DiskStats before;
    {
        Disk disk(large.path, 0);
        require(disk.inspect("/jobs/1/tiles/0").target.inode == identity &&
                disk.read("/jobs/1/tiles/0") == payload, "expanded file changed");
        before = disk.stats();
        expectError(std::errc::no_such_file_or_directory, [&] { disk.removeTrees("/jobs", {"1","99"}); });
        require(disk.exists("/jobs/1/tiles/0"), "partial batch delete");
    }
    auto remove = [&] { Disk disk(large.path, 0); disk.removeTrees("/jobs", {"1","2","3","4"}); };
    killAt("journal-prepared", remove);
    { Disk disk(large.path, 0); require(disk.list("/jobs").size() == 18, "uncommitted batch deletion"); }
    killAt("journal-committed", remove);
    Disk disk(large.path, 0);
    require(disk.list("/jobs").size() == 14 && !disk.exists("/jobs/1") &&
            disk.read("/jobs/18/result") == Bytes({71}), "committed batch deletion");
    require(disk.stats().free_blocks == before.free_blocks + 1048 &&
            disk.stats().free_inodes == before.free_inodes + 6, "delete did not reclaim blocks/inodes");
    disk.put("/new", payload);
    require(disk.read("/new") == payload, "reallocated blocks");
    Disk original(small.path, 0);
    require(original.read("/jobs/1/tiles/0") == payload, "growth modified source");
}

void crashRecovery() {
    const Bytes old(17 * block_size + 1, 1), next(1039 * block_size + 3, 7);
    for (const std::string op : {"create", "replace", "remove", "mkdir"}) {
        TempImage base, reference;
        ::unlink(reference.path.c_str());
        DiskStats before{};
        {
            Disk disk(base.path, 8 * 1024 * 1024);
            disk.put("/keep", {91});
            if (op == "replace" || op == "remove") disk.put("/x", old);
            for (int i = static_cast<int>(disk.list("/").size()); i < 15; ++i)
                disk.put("/s" + std::to_string(i), {});
            before = disk.stats();
        }
        const auto mutate = [&](Disk& disk) {
            if (op == "mkdir") disk.mkdir("/x");
            else if (op == "remove") disk.remove("/x");
            else disk.put("/x", next);
        };
        Disk::copyImage(base.path, reference.path);
        DiskStats after{};
        {
            Disk disk(reference.path, 0);
            mutate(disk);
            after = disk.stats();
        }
        for (const char* checkpoint : {"payload-durable", "journal-prepared", "journal-committed",
                                       "home-write", "home-durable"}) {
            TempImage image;
            ::unlink(image.path.c_str());
            Disk::copyImage(base.path, image.path);
            killAt(checkpoint, [&] { Disk disk(image.path, 0); mutate(disk); });
            const bool committed = std::strcmp(checkpoint, "payload-durable") != 0 &&
                                   std::strcmp(checkpoint, "journal-prepared") != 0;
            if (committed) killAt("home-write", [&] { Disk recovering(image.path, 0); });
            Disk disk(image.path, 0);
            require(sameStats(disk.stats(), committed ? after : before), "recovery leaked allocated space");
            require(disk.read("/keep") == Bytes({91}), "recovery changed an unrelated file");
            if (committed && op == "mkdir") require(disk.list("/x").empty(), "recovered directory is invalid");
            else if (committed && op != "remove") require(disk.read("/x") == next, "committed data lost");
            else if (!committed && (op == "remove" || op == "replace"))
                require(disk.read("/x") == old, "uncommitted operation destroyed old data");
            else require(!disk.exists("/x"), "directory entry partially committed");
            require(!std::filesystem::exists(image.path + ".tileflow-journal"), "hot journal left behind");
        }
    }
}

void interruptedFormatAndCorruptJournal() {
    for (const char* checkpoint : {"format-intent", "format-sized"}) {
        TempImage image;
        killAt(checkpoint, [&] { Disk disk(image.path, 64 * block_size); });
        killAt("format-sized", [&] { Disk retry(image.path, 0); });
        Disk recovered(image.path, 0);
        require(std::filesystem::file_size(image.path) == 64 * block_size, "lost format capacity");
        require(recovered.list("/").empty(), "interrupted format retained directory entries");
        recovered.put("/ok", {1});
        require(recovered.read("/ok") == Bytes({1}), "recovered empty image unusable");
    }
    TempImage image;
    { Disk empty(image.path, 64 * block_size); }
    killAt("journal-committed", [&] { Disk disk(image.path, 0); disk.put("/ok", {42}); });
    const auto journal = image.path + ".tileflow-journal";
    auto flip = [&] {
        std::fstream stream(journal, std::ios::binary | std::ios::in | std::ios::out);
        stream.exceptions(std::ios::failbit | std::ios::badbit);
        stream.seekg(60);
        char byte;
        stream.get(byte);
        stream.seekp(60);
        stream.put(static_cast<char>(byte ^ 1));
        stream.close();
    };
    flip();
    expectError(std::errc::io_error, [&] { Disk corrupt(image.path, 0); });
    flip();
    Disk repaired(image.path, 0);
    require(repaired.read("/ok") == Bytes({42}), "journal did not recover after checksum repair");
}
#endif

} // namespace

int main() {
    try {
        persistenceAndRecycling();
        blockExhaustion();
        inodeExhaustion();
        cacheCoherence();
        cacheSnapshots();
        backupRestore();
#ifdef TILEFLOW_DISK_TESTING
        growthAndAtomicRemoval();
        crashRecovery();
        interruptedFormatAndCorruptJournal();
#endif
        std::cout << "disk tests passed\n";
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
