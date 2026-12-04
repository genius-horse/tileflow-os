#pragma once

#include <cstddef>
#include <cstdint>
#include <memory>
#include <string>
#include <vector>

namespace tileflow {

using Bytes = std::vector<std::uint8_t>;

struct DiskEntry {
    std::string name;
    std::uint32_t inode;
    bool directory;
    std::uint64_t bytes;
};

struct BlockBucket {
    std::uint32_t first, count, used;
};

struct DiskInspection {
    DiskEntry target;
    std::uint32_t block_size, blocks, inode_start, bitmap_start, data_start;
    std::uint64_t file_blocks;
    std::vector<std::uint32_t> pointers;
    std::vector<BlockBucket> occupancy;
    std::size_t entry_count;
    std::vector<DiskEntry> children;
};

struct DiskStats {
    std::size_t total_blocks;
    std::size_t free_blocks;
    std::size_t total_inodes;
    std::size_t free_inodes;
    std::size_t cache_capacity;
    std::uint64_t cache_hits;
    std::uint64_t cache_misses;
};

// A detached read-only observation of the real file-payload cache. Observing it
// does not read payload blocks, count hits/misses, or change replacement order.
struct DiskCacheSnapshot {
    std::size_t capacity;
    std::uint64_t hits, misses;
    std::vector<std::uint32_t> blocks_mru_to_lru;
};

// A fixed-size disk image with one owner and serialized operations. The capacity
// applies when creating an empty image. Block statistics count usable data blocks.
class Disk {
public:
    Disk(const std::string& path, std::size_t capacity_bytes, std::size_t cache_blocks = 64);
    ~Disk();

    Disk(const Disk&) = delete;
    Disk& operator=(const Disk&) = delete;

    void mkdir(const std::string& absolute_path);
    void put(const std::string& absolute_path, const Bytes& bytes);
    Bytes read(const std::string& absolute_path) const;
    bool exists(const std::string& absolute_path) const;
    std::vector<std::string> list(const std::string& absolute_path) const;
    void remove(const std::string& absolute_path);
    DiskStats stats() const;
    DiskCacheSnapshot cacheSnapshot() const;
    DiskInspection inspect(const std::string& path, std::size_t offset = 0) const;
    // Offline whole-image backup or restore. Destination must be a new path.
    static void copyImage(const std::string& source, const std::string& destination);

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

} // namespace tileflow
