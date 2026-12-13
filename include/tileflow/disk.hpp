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
    std::vector<std::uint32_t> index_blocks;
    std::vector<BlockBucket> occupancy;
    Bytes bitmap;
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

// Measured under the same disk lock as the read. Each file may span many blocks.
struct CacheRead {
    std::string path, purpose;
    std::int64_t time;
    std::uint64_t hits, misses, evictions;
    std::uint32_t last_block, last_evicted;
};

// A detached read-only observation of the real file-payload cache. Observing it
// does not read payload blocks, count hits/misses, or change replacement order.
struct DiskCacheSnapshot {
    std::size_t capacity;
    std::uint64_t hits, misses;
    std::vector<std::uint32_t> blocks_mru_to_lru;
    std::uint64_t evictions;
    std::vector<CacheRead> recent;
};

// A fixed-size disk image with one owner and serialized operations. The capacity
// applies when creating an empty image. Block statistics count usable data blocks.
class Disk {
public:
    Disk(const std::string& path, std::size_t capacity_bytes, std::size_t cache_blocks = 64);
    // Offline inspection only. Borrow a read-only descriptor to a sealed backup.
    static std::unique_ptr<const Disk> snapshot(int fd);
    ~Disk();

    Disk(const Disk&) = delete;
    Disk& operator=(const Disk&) = delete;

    void mkdir(const std::string& absolute_path);
    void put(const std::string& absolute_path, const Bytes& bytes);
    Bytes read(const std::string& absolute_path, const char* purpose = nullptr,
               CacheRead* receipt = nullptr) const;
    bool exists(const std::string& absolute_path) const;
    std::vector<std::string> list(const std::string& absolute_path) const;
    void remove(const std::string& absolute_path);
    // Remove sibling trees in one metadata transaction, including all indexes.
    void removeTrees(const std::string& directory, const std::vector<std::string>& names);
    std::size_t treeBlocks(const std::string& path) const;
    DiskStats stats() const;
    DiskCacheSnapshot cacheSnapshot(bool with_history = false) const;
    DiskInspection inspect(const std::string& path, std::size_t offset = 0, bool bitmap = false,
                           bool all_pointers = false) const;
    // Offline whole-image backup or restore. Destination must be a new path.
    static void copyImage(const std::string& source, const std::string& destination,
                          std::size_t grow_to = 0);

private:
    explicit Disk(int snapshot_fd);
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

} // namespace tileflow
