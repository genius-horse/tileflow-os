#include "tileflow/disk.hpp"

#include <algorithm>
#include <array>
#include <cerrno>
#include <chrono>
#include <deque>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <unordered_set>
#include <limits>
#include <list>
#include <mutex>
#include <optional>
#include <string_view>
#include <system_error>
#include <unordered_map>
#include <utility>

#include <fcntl.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>

namespace tileflow {
namespace {

using Id = std::uint32_t;
constexpr std::size_t block_size = 4096;
constexpr std::size_t direct_slots = 12;
constexpr std::size_t index_slots = block_size / sizeof(Id);
constexpr std::size_t max_file_blocks = direct_slots + index_slots + index_slots * index_slots;
constexpr std::size_t max_name_length = 255;
constexpr std::array<char, 8> disk_magic{'T', 'I', 'L', 'E', 'F', 'S', '1', '\0'};
constexpr Id disk_version = 1;
constexpr Id root = 0;

using Block = std::array<Id, index_slots>;

// Only metadata is logged. File payload is copy-on-write. Even a maximally
// fragmented replacement is bounded: at most two file maps of changed bits,
// plus the index blocks for one new file and one directory entry.
constexpr std::size_t journal_limit = 64 * 1024 * 1024;
constexpr std::array<char, 8> journal_magic{'T', 'I', 'L', 'E', 'L', 'O', 'G', '1'};
constexpr std::array<char, 8> format_magic{'T', 'I', 'L', 'E', 'I', 'N', 'I', '1'};
constexpr std::array<char, 8> commit_marker{'C', 'O', 'M', 'M', 'I', 'T', '1', '!'};
constexpr std::string_view journal_suffix = ".tileflow-journal";
struct JournalHeader {
    std::array<char, 8> magic;
    std::uint64_t device, inode, image_size, body_size, checksum;
};
static_assert(sizeof(JournalHeader) == 48);

struct Superblock {
    std::array<char, 8> magic;
    Id version;
    Id bytes_per_block;
    Id block_count;
    Id inode_count;
    Id inode_start;
    Id bitmap_start;
    Id data_start;
    Id reserved;
    std::uint64_t capacity_bytes;
};

enum class InodeKind : Id { free, file, directory };

struct Inode {
    std::uint64_t size = 0;
    InodeKind kind = InodeKind::free;
    std::array<Id, direct_slots> direct{};
    Id single = 0;
    Id doubly = 0;
    std::array<Id, 15> reserved{};
};

struct DirectoryEntry {
    Id inode;
    char name[max_name_length + 1];
};

static_assert(sizeof(Superblock) == 48);
static_assert(sizeof(Inode) == 128);
static_assert(sizeof(DirectoryEntry) == 260);
static_assert(sizeof(Block) == block_size);
static_assert(sizeof(off_t) >= 8);
#if defined(__BYTE_ORDER__) && defined(__ORDER_LITTLE_ENDIAN__)
static_assert(__BYTE_ORDER__ == __ORDER_LITTLE_ENDIAN__, "the disk format uses little-endian fields");
#endif

[[noreturn]] void fail(int error, const std::string& description) {
    throw std::system_error(error, std::generic_category(), description);
}

const std::string& imageName(const std::string& path) {
    if (path.size() >= journal_suffix.size() &&
        path.compare(path.size() - journal_suffix.size(), journal_suffix.size(), journal_suffix) == 0)
        fail(EINVAL, "disk journal filename is reserved");
    return path;
}

std::size_t capacityBlocks(std::uint64_t capacity) {
    const auto blocks = capacity / block_size;
    if (blocks < 8 || blocks >= std::numeric_limits<Id>::max())
        fail(EINVAL, "disk capacity is outside the supported range");
    return static_cast<std::size_t>(blocks);
}

class File {
public:
    explicit File(int fd) : fd(fd) {}
    ~File() { if (fd >= 0) ::close(fd); }
    File(const File&) = delete;
    File& operator=(const File&) = delete;
    int fd;
};

void syncFile(int fd) {
    while (::fsync(fd) < 0) {
        if (errno != EINTR) fail(errno, "sync disk or journal");
    }
}

void syncParent(const std::filesystem::path& path) {
    auto parent = path.parent_path();
    if (parent.empty()) parent = ".";
    File dir(::open(parent.c_str(), O_RDONLY | O_DIRECTORY | O_CLOEXEC));
    if (dir.fd < 0) fail(errno, "open parent directory");
    syncFile(dir.fd);
}

std::uint64_t checksum(const Bytes& data) {
    std::uint64_t hash = 14695981039346656037ULL;
    for (auto byte : data) hash = (hash ^ byte) * 1099511628211ULL;
    return hash;
}

void append(Bytes& bytes, const void* data, std::size_t size) {
    auto* first = static_cast<const std::uint8_t*>(data);
    bytes.insert(bytes.end(), first, first + size);
}

void logWrite(Bytes& body, std::uint64_t offset, const void* data, std::size_t size) {
    if (size > journal_limit || body.size() + 12 + size > journal_limit)
        fail(EFBIG, "transaction exceeds metadata journal limit");
    const auto length = static_cast<std::uint32_t>(size);
    append(body, &offset, sizeof(offset));
    append(body, &length, sizeof(length));
    append(body, data, length);
}

#ifdef TILEFLOW_DISK_TESTING
extern "C" void tileflow_disk_test_phase(const char*);
void phase(const char* name) { tileflow_disk_test_phase(name); }
#else
void phase(const char*) {}
#endif

std::uint64_t roundUp(std::uint64_t size, std::uint64_t divisor) {
    return size / divisor + (size % divisor != 0);
}

std::uint64_t offsetOf(Id block) {
    return static_cast<std::uint64_t>(block) * block_size;
}

std::size_t bitmapBytes(Id blocks) {
    return static_cast<std::size_t>(roundUp(blocks, 8));
}

bool allocated(const Bytes& bitmap, Id id) {
    return (bitmap[id / 8] & (1U << (id % 8))) != 0;
}

void mark(Bytes& bitmap, Id id, bool in_use) {
    auto& byte = bitmap[id / 8];
    const auto mask = static_cast<std::uint8_t>(1U << (id % 8));
    byte = in_use ? byte | mask : byte & static_cast<std::uint8_t>(~mask);
}

using Components = std::vector<std::string_view>;

Components splitPath(std::string_view path) {
    if (path.empty() || path.front() != '/' || path.find('\0') != std::string_view::npos) {
        fail(EINVAL, "invalid absolute path");
    }
    Components components;
    auto begin = path.find_first_not_of('/');
    while (begin != std::string_view::npos) {
        const auto end = path.find('/', begin);
        const auto component = path.substr(begin, end - begin);
        if (component.size() > max_name_length) {
            fail(ENAMETOOLONG, "path component");
        }
        if (component == "." || component == "..") {
            fail(EINVAL, "relative path component");
        }
        components.push_back(component);
        begin = end == std::string_view::npos ? end : path.find_first_not_of('/', end);
    }
    return components;
}

using Entries = std::vector<DirectoryEntry>;

Entries::const_iterator findEntry(const Entries& entries, std::string_view name) {
    return std::find_if(entries.begin(), entries.end(), [name](const DirectoryEntry& entry) {
        return name == entry.name;
    });
}

DirectoryEntry makeEntry(Id id, std::string_view name) {
    DirectoryEntry entry{};
    entry.inode = id;
    std::copy(name.begin(), name.end(), entry.name);
    return entry;
}

} // namespace

struct Disk::Impl {
    struct Transaction;
    struct Parent {
        Id id;
        Inode inode;
        Entries entries;
    };

    Impl(const std::string& path, std::size_t capacity, std::size_t cache_blocks, bool existing = false, int snapshot_fd = -1);
    ~Impl() { ::close(fd); }

    void readExact(void* buffer, std::size_t size, std::uint64_t offset) const;
    void writeExact(const void* buffer, std::size_t size, std::uint64_t offset) const;
    void initialize(std::size_t capacity);
    void format(std::size_t capacity);
    void finishFormat(std::size_t capacity);
    void load(std::uint64_t size);
    void recover();
    void commitJournal(const Bytes& body);
    void replay(const Bytes& body);
    void clearJournal();
    void usable() const { if (unavailable) fail(EIO, "disk needs reopening for journal recovery"); }
    void invalidate(Id block);
    void readPayload(Id id, void* output, std::size_t size) const;
    std::uint64_t dataOffset(Id id) const;
    std::uint64_t inodeOffset(Id id) const;
    Block readBlock(Id id) const;
    Id readIndex(Id id, std::size_t slot) const;
    Id dataBlock(const Inode& inode, std::size_t slot) const;
    void readData(const Inode& inode, void* destination, std::size_t size) const;
    std::size_t checkedSize(const Inode& inode) const;
    Entries readDirectory(const Inode& inode) const;
    std::optional<Id> resolve(const Components& path, std::size_t count) const;
    Id lookup(const Components& path) const;
    Parent parentOf(const Components& path) const;
    Id freeInode() const;

    int fd;
    std::filesystem::path journal;
    struct stat identity {};
    bool unavailable = false;
    const std::size_t cache_capacity;
    mutable std::uint64_t hits = 0, misses = 0, evictions = 0;
    mutable Id last_read = 0, last_evicted = 0;
    std::deque<CacheRead> recent;
    using Cache = std::list<std::pair<Id, Block>>;
    mutable Cache lru;
    mutable std::unordered_map<Id, Cache::iterator> cached;
    Superblock super{};
    std::vector<Inode> inodes;
    Bytes bitmap;
    Id block_hint = 0;
    Id inode_hint = 1;
    mutable std::optional<DiskStats> counts;
    mutable std::mutex mutex;
    void growInto(const std::string& staging, std::size_t capacity) const;
    std::vector<Id> descendants(std::vector<Id> ids) const;
};

Disk::Impl::Impl(const std::string& path, std::size_t capacity, std::size_t cache_blocks, bool existing, int snapshot_fd)
    : fd(snapshot_fd >= 0 ? ::fcntl(snapshot_fd, F_DUPFD_CLOEXEC, 3) : ::open(imageName(path).c_str(), O_RDWR | (existing ? 0 : O_CREAT) | O_CLOEXEC, 0600)),
      cache_capacity(cache_blocks) {
    if (fd < 0 && snapshot_fd < 0 && existing && (errno == EACCES || errno == EROFS))
        fd = ::open(path.c_str(), O_RDONLY | O_CLOEXEC);
    if (fd < 0) {
        fail(errno, "open disk image " + path);
    }
    try {
        if (::flock(fd, LOCK_EX | LOCK_NB) < 0) {
            fail(errno, "lock disk image " + path);
        }
        if (::fstat(fd, &identity) < 0) {
            fail(errno, "stat disk image " + path);
        }
        if (!S_ISREG(identity.st_mode)) {
            fail(EINVAL, "disk image must be a regular file");
        }
        if (identity.st_nlink != 1)
            fail(EMLINK, "journaled disk requires a single image pathname");
        if (snapshot_fd >= 0) {
            // Never format, replay a journal or open the live image on this path.
            if ((::fcntl(fd, F_GETFL) & O_ACCMODE) != O_RDONLY || identity.st_size <= 0)
                fail(EINVAL, "expected a nonempty read-only backup");
            load(static_cast<std::uint64_t>(identity.st_size));
            return;
        }
        journal = imageName(std::filesystem::canonical(path).string()) + std::string(journal_suffix);
        recover();
        if (identity.st_size == 0) {
            if (existing) fail(EINVAL, "empty source image");
            format(capacity);
        } else {
            load(static_cast<std::uint64_t>(identity.st_size));
        }
    } catch (...) {
        ::close(fd);
        throw;
    }
}

namespace {
void readAt(int fd, void* buffer, std::size_t size, std::uint64_t offset) {
    auto* output = static_cast<std::uint8_t*>(buffer);
    while (size != 0) {
        const auto count = ::pread(fd, output, size, static_cast<off_t>(offset));
        if (count < 0) {
            if (errno == EINTR) {
                continue;
            }
            fail(errno, "read disk image");
        }
        if (count == 0) {
            fail(EIO, "unexpected end of disk image");
        }
        const auto transferred = static_cast<std::size_t>(count);
        output += transferred;
        size -= transferred;
        offset += transferred;
    }
}

void writeAt(int fd, const void* buffer, std::size_t size, std::uint64_t offset) {
    const auto* input = static_cast<const std::uint8_t*>(buffer);
    while (size != 0) {
        const auto count = ::pwrite(fd, input, size, static_cast<off_t>(offset));
        if (count < 0) {
            if (errno == EINTR) {
                continue;
            }
            fail(errno, "write disk image");
        }
        if (count == 0) {
            fail(EIO, "incomplete disk image write");
        }
        const auto transferred = static_cast<std::size_t>(count);
        input += transferred;
        size -= transferred;
        offset += transferred;
    }
}
} // namespace

void Disk::Impl::readExact(void* buffer, std::size_t size, std::uint64_t offset) const {
    readAt(fd, buffer, size, offset);
}

void Disk::Impl::writeExact(const void* buffer, std::size_t size, std::uint64_t offset) const {
    writeAt(fd, buffer, size, offset);
}

void Disk::Impl::clearJournal() {
    if (::unlink(journal.c_str()) < 0) fail(errno, "remove disk journal");
    syncParent(journal);
}

void Disk::Impl::format(std::size_t capacity) {
    capacityBlocks(capacity);
    File log(::open(journal.c_str(), O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600));
    if (log.fd < 0) fail(errno, "create disk format journal");
    const JournalHeader intent{format_magic, identity.st_dev, identity.st_ino, capacity, 0,
                               ~static_cast<std::uint64_t>(capacity)};
    writeAt(log.fd, &intent, sizeof(intent), 0);
    syncFile(log.fd);
    syncParent(journal);
    phase("format-intent");
    finishFormat(capacity);
}

void Disk::Impl::finishFormat(std::size_t capacity) {
    // A durable format intent belongs only to a previously empty image.
    // Restart its initialization from scratch if killed after ftruncate.
    if (::ftruncate(fd, 0) < 0) fail(errno, "restart empty image initialization");
    initialize(capacity);
    syncFile(fd);
    clearJournal();
    identity.st_size = static_cast<off_t>(capacity);
}

void Disk::Impl::replay(const Bytes& body) {
    // Validate every record before any home write (including during recovery).
    for (bool apply : {false, true}) {
        std::size_t at = 0;
        while (at != body.size()) {
            if (body.size() - at < 12) fail(EIO, "truncated journal record");
            std::uint64_t offset;
            std::uint32_t length;
            std::memcpy(&offset, body.data() + at, sizeof(offset));
            std::memcpy(&length, body.data() + at + 8, sizeof(length));
            at += 12;
            const auto image_size = static_cast<std::uint64_t>(identity.st_size);
            if (!length || length > body.size() - at || offset < block_size ||
                offset > image_size || length > image_size - offset)
                fail(EIO, "invalid journal write bounds");
            if (apply) {
                writeExact(body.data() + at, length, offset);
                phase("home-write");
            }
            at += length;
        }
    }
    syncFile(fd);
}

void Disk::Impl::recover() {
    File log(::open(journal.c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK));
    if (log.fd < 0) {
        if (errno == ENOENT) return;
        fail(errno, "open disk journal");
    }
    struct stat info {};
    if (::fstat(log.fd, &info) < 0) fail(errno, "stat disk journal");
    if (!S_ISREG(info.st_mode) || info.st_nlink != 1) fail(EIO, "invalid journal file");
    JournalHeader header{};
    if (info.st_size < static_cast<off_t>(sizeof(header))) {
        // A killed writer may leave a partial header before any metadata changes.
        std::array<char, 8> prefix{};
        const auto length = std::min<std::size_t>(prefix.size(), info.st_size);
        readAt(log.fd, prefix.data(), length, 0);
        if (!std::equal(prefix.begin(), prefix.begin() + length, journal_magic.begin()) &&
            !std::equal(prefix.begin(), prefix.begin() + length, format_magic.begin()))
            fail(EIO, "unrecognized disk journal");
        clearJournal();
        return;
    }
    readAt(log.fd, &header, sizeof(header), 0);
    if (header.device != identity.st_dev || header.inode != identity.st_ino)
        fail(EIO, "journal does not match disk image");
    if (header.magic == format_magic) {
        if (info.st_size != sizeof(header) || header.body_size || header.checksum != ~header.image_size)
            fail(EIO, "invalid disk format intent");
        capacityBlocks(header.image_size);
        finishFormat(header.image_size);
        return;
    }
    if (header.magic != journal_magic || header.image_size != static_cast<std::uint64_t>(identity.st_size) ||
        !header.body_size || header.body_size > journal_limit)
        fail(EIO, "journal does not match disk image");
    const auto expected = sizeof(header) + header.body_size + commit_marker.size();
    const auto actual = static_cast<std::uint64_t>(info.st_size);
    if (actual < expected) {
        clearJournal();
        return;
    }
    if (actual != expected) fail(EIO, "invalid disk journal size");
    std::array<char, 8> marker{};
    readAt(log.fd, marker.data(), marker.size(), sizeof(header) + header.body_size);
    if (marker != commit_marker) fail(EIO, "invalid journal commit marker");
    Bytes body(header.body_size);
    readAt(log.fd, body.data(), body.size(), sizeof(header));
    if (checksum(body) != header.checksum) fail(EIO, "journal checksum mismatch");
    replay(body);
    clearJournal();
}

void Disk::Impl::commitJournal(const Bytes& body) {
    try {
        // Payload blocks have already been written to previously free space.
        syncFile(fd);
        phase("payload-durable");
        File log(::open(journal.c_str(), O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600));
        if (log.fd < 0) fail(errno, "create disk journal");
        const JournalHeader header{journal_magic, identity.st_dev, identity.st_ino,
                                   static_cast<std::uint64_t>(identity.st_size),
                                   body.size(), checksum(body)};
        writeAt(log.fd, &header, sizeof(header), 0);
        writeAt(log.fd, body.data(), body.size(), sizeof(header));
        syncFile(log.fd);
        phase("journal-prepared");
        writeAt(log.fd, commit_marker.data(), commit_marker.size(), sizeof(header) + body.size());
        syncFile(log.fd);
        syncParent(journal);
        phase("journal-committed");
        replay(body);
        phase("home-durable");
        clearJournal();
    } catch (...) {
        // The commit marker may have reached storage. Reopen under the image
        // lock to resolve it before exposing any further reads or mutations.
        unavailable = true;
        throw;
    }
}

void Disk::Impl::initialize(std::size_t capacity) {
    const auto blocks = capacityBlocks(capacity);
    const auto inode_count = std::clamp<std::size_t>(blocks, 64, 262144);
    const auto bitmap_start = 1 + roundUp(inode_count * sizeof(Inode), block_size);
    const auto data_start = bitmap_start + roundUp(bitmapBytes(static_cast<Id>(blocks)), block_size);
    super = {disk_magic, disk_version, block_size, static_cast<Id>(blocks),
             static_cast<Id>(inode_count), 1, static_cast<Id>(bitmap_start),
             static_cast<Id>(data_start), 0, capacity};
    inodes.resize(super.inode_count);
    inodes[root].kind = InodeKind::directory;
    bitmap.resize(bitmapBytes(super.block_count));
    for (Id id = 0; id < super.data_start; ++id) {
        mark(bitmap, id, true);
    }
    if (::ftruncate(fd, static_cast<off_t>(capacity)) < 0) {
        fail(errno, "set disk image capacity");
    }
    phase("format-sized");
    writeExact(&inodes[root], sizeof(Inode), inodeOffset(root));
    writeExact(bitmap.data(), bitmap.size(), offsetOf(super.bitmap_start));
    writeExact(&super, sizeof(super), 0);
    block_hint = super.data_start;
}

void Disk::Impl::load(std::uint64_t size) {
    readExact(&super, sizeof(super), 0);
    if (super.magic != disk_magic || super.version != disk_version ||
        super.bytes_per_block != block_size || super.capacity_bytes != size ||
        super.block_count != size / block_size ||
        super.block_count == std::numeric_limits<Id>::max() || super.inode_start != 1 ||
        super.inode_count < 64 || super.inode_count > 262144 ||
        super.bitmap_start != 1 + roundUp(static_cast<std::uint64_t>(super.inode_count) *
                                             sizeof(Inode), block_size) ||
        super.data_start != super.bitmap_start + roundUp(bitmapBytes(super.block_count), block_size) ||
        super.data_start >= super.block_count) {
        fail(EINVAL, "invalid disk image format");
    }
    inodes.resize(super.inode_count);
    readExact(inodes.data(), inodes.size() * sizeof(Inode), inodeOffset(root));
    bitmap.resize(bitmapBytes(super.block_count));
    readExact(bitmap.data(), bitmap.size(), offsetOf(super.bitmap_start));
    if (inodes[root].kind != InodeKind::directory) {
        fail(EIO, "invalid root inode");
    }
    block_hint = super.data_start;
}

std::uint64_t Disk::Impl::dataOffset(Id id) const {
    if (id < super.data_start || id >= super.block_count) {
        fail(EIO, "invalid data block pointer");
    }
    return offsetOf(id);
}

std::uint64_t Disk::Impl::inodeOffset(Id id) const {
    return offsetOf(super.inode_start) + static_cast<std::uint64_t>(id) * sizeof(Inode);
}

Block Disk::Impl::readBlock(Id id) const {
    Block storage;
    readExact(storage.data(), block_size, dataOffset(id));
    return storage;
}

Id Disk::Impl::readIndex(Id id, std::size_t slot) const {
    Id pointer;
    readExact(&pointer, sizeof(pointer), dataOffset(id) + slot * sizeof(pointer));
    return pointer;
}

Id Disk::Impl::dataBlock(const Inode& inode, std::size_t slot) const {
    if (slot < direct_slots) {
        return inode.direct[slot];
    }
    slot -= direct_slots;
    if (slot < index_slots) {
        return readIndex(inode.single, slot);
    }
    slot -= index_slots;
    const auto index = readIndex(inode.doubly, slot / index_slots);
    return readIndex(index, slot % index_slots);
}

void Disk::Impl::invalidate(Id id) {
    auto found = cached.find(id);
    if (found != cached.end()) {
        lru.erase(found->second);
        cached.erase(found);
    }
}

void Disk::Impl::readPayload(Id id, void* output, std::size_t size) const {
    last_read = id;
    const auto found = cached.find(id);
    if (found != cached.end()) {
        ++hits;
        lru.splice(lru.begin(), lru, found->second);
    } else {
        ++misses;
        if (cache_capacity == 0) {
            readExact(output, size, dataOffset(id));
            return;
        }
        auto block = readBlock(id);
        if (lru.size() == cache_capacity) {
            ++evictions;
            last_evicted = lru.back().first;
            cached.erase(last_evicted);
            lru.pop_back();
        }
        lru.emplace_front(id, std::move(block));
        try {
            cached.emplace(id, lru.begin());
        } catch (...) {
            lru.pop_front();
            throw;
        }
    }
    std::memcpy(output, lru.front().second.data(), size);
}

void Disk::Impl::readData(const Inode& inode, void* destination, std::size_t size) const {
    auto* output = static_cast<std::uint8_t*>(destination);
    for (std::size_t slot = 0; size != 0; ++slot) {
        const auto part = std::min(size, block_size);
        const auto id = dataBlock(inode, slot);
        if (inode.kind == InodeKind::file) readPayload(id, output, part);
        else readExact(output, part, dataOffset(id));
        output += part;
        size -= part;
    }
}

std::size_t Disk::Impl::checkedSize(const Inode& inode) const {
    const auto max_blocks = std::min<std::uint64_t>(max_file_blocks,
                                                    super.block_count - super.data_start);
    if (inode.size > max_blocks * block_size || inode.size > std::numeric_limits<std::size_t>::max()) {
        fail(EIO, "invalid inode size");
    }
    return static_cast<std::size_t>(inode.size);
}

Entries Disk::Impl::readDirectory(const Inode& inode) const {
    if (inode.kind != InodeKind::directory) {
        fail(ENOTDIR, "read directory");
    }
    const auto size = checkedSize(inode);
    if (size % sizeof(DirectoryEntry) != 0 || size / sizeof(DirectoryEntry) >= inodes.size()) {
        fail(EIO, "invalid directory size");
    }
    Entries entries(size / sizeof(DirectoryEntry));
    readData(inode, entries.data(), size);
    for (const auto& entry : entries) {
        if (entry.inode == root || entry.inode >= inodes.size() ||
            inodes[entry.inode].kind == InodeKind::free || entry.name[0] == '\0' ||
            !std::memchr(entry.name, '\0', sizeof(entry.name))) {
            fail(EIO, "invalid directory entry");
        }
    }
    return entries;
}

std::optional<Id> Disk::Impl::resolve(const Components& path, std::size_t count) const {
    Id current = root;
    for (std::size_t i = 0; i < count; ++i) {
        const auto entries = readDirectory(inodes[current]);
        const auto entry = findEntry(entries, path[i]);
        if (entry == entries.end()) {
            return std::nullopt;
        }
        current = entry->inode;
    }
    return current;
}

Id Disk::Impl::lookup(const Components& path) const {
    const auto result = resolve(path, path.size());
    if (!result) {
        fail(ENOENT, "path does not exist");
    }
    return *result;
}

Disk::Impl::Parent Disk::Impl::parentOf(const Components& path) const {
    const auto id = resolve(path, path.size() - 1);
    if (!id) {
        fail(ENOENT, "parent directory does not exist");
    }
    return {*id, inodes[*id], readDirectory(inodes[*id])};
}

Id Disk::Impl::freeInode() const {
    for (Id id = inode_hint; id < inodes.size(); ++id) {
        if (inodes[id].kind == InodeKind::free) {
            return id;
        }
    }
    fail(ENOSPC, "disk inode table is full");
}

// Allocation and index changes are staged in memory. New payload only touches
// free blocks; committed metadata is replayable after an interrupted write.
struct Disk::Impl::Transaction {
    explicit Transaction(Impl& disk) : disk(disk), bitmap(disk.bitmap), hint(disk.block_hint) {}

    Id allocate() {
        while (hint < disk.super.block_count && allocated(bitmap, hint)) {
            ++hint;
        }
        if (hint == disk.super.block_count) {
            fail(ENOSPC, "disk data region is full");
        }
        const auto id = hint++;
        mark(bitmap, id, true);
        disk.invalidate(id);
        return id;
    }

    void release(Id id) {
        disk.dataOffset(id);
        if (!allocated(bitmap, id)) {
            fail(EIO, "freeing an unused data block");
        }
        mark(bitmap, id, false);
        disk.invalidate(id);
        hint = std::min(hint, id);
        changed_blocks.erase(id);
    }

    Block& edit(Id id) {
        const auto existing = changed_blocks.find(id);
        if (existing != changed_blocks.end()) {
            return existing->second;
        }
        return changed_blocks.emplace(id, disk.readBlock(id)).first->second;
    }

    Block& editIndex(Id& id) {
        if (id == 0) {
            id = allocate();
            return changed_blocks.emplace(id, Block{}).first->second;
        }
        return edit(id);
    }

    Id ensureDataBlock(Inode& inode, std::size_t slot) {
        if (slot < direct_slots) {
            return ensure(inode.direct[slot]);
        }
        slot -= direct_slots;
        if (slot < index_slots) {
            return ensure(editIndex(inode.single)[slot]);
        }
        slot -= index_slots;
        auto& outside = editIndex(inode.doubly);
        auto& inside = editIndex(outside[slot / index_slots]);
        return ensure(inside[slot % index_slots]);
    }

    Id ensure(Id& id) {
        if (id == 0) {
            id = allocate();
        }
        return id;
    }

    void writeEntry(Inode& inode, std::size_t position, const DirectoryEntry& entry) {
        std::size_t offset = position * sizeof(DirectoryEntry);
        const auto old_blocks = roundUp(inode.size, block_size);
        const auto* source = reinterpret_cast<const std::uint8_t*>(&entry);
        auto remaining = sizeof(DirectoryEntry);
        while (remaining != 0) {
            const auto slot = offset / block_size;
            const auto id = ensureDataBlock(inode, slot);
            const auto within = offset % block_size;
            const auto part = std::min(remaining, block_size - within);
            auto& storage = slot < old_blocks ? edit(id) : changed_blocks.emplace(id, Block{}).first->second;
            std::memcpy(reinterpret_cast<std::uint8_t*>(storage.data()) + within, source, part);
            source += part;
            offset += part;
            remaining -= part;
        }
        inode.size = std::max<std::uint64_t>(inode.size, offset);
    }

    void eraseEntry(Inode& inode, const Entries& entries, std::size_t position) {
        if (position + 1 != entries.size()) {
            writeEntry(inode, position, entries.back());
        }
        const auto old_blocks = roundUp(inode.size, block_size);
        inode.size -= sizeof(DirectoryEntry);
        if (roundUp(inode.size, block_size) < old_blocks) {
            releaseLastDataBlock(inode, static_cast<std::size_t>(old_blocks - 1));
        }
    }

    void releaseLastDataBlock(Inode& inode, std::size_t slot) {
        release(disk.dataBlock(inode, slot));
        if (slot < direct_slots) {
            inode.direct[slot] = 0;
            return;
        }
        slot -= direct_slots;
        if (slot < index_slots) {
            if (slot == 0) {
                release(inode.single);
                inode.single = 0;
            } else {
                edit(inode.single)[slot] = 0;
            }
            return;
        }
        slot -= index_slots;
        const auto group = slot / index_slots;
        const auto pointer = disk.readIndex(inode.doubly, group);
        if (slot % index_slots != 0) {
            edit(pointer)[slot % index_slots] = 0;
        } else if (group == 0) {
            release(pointer);
            release(inode.doubly);
            inode.doubly = 0;
        } else {
            release(pointer);
            edit(inode.doubly)[group] = 0;
        }
    }

    void releaseIndex(Id id) {
        const auto pointers = disk.readBlock(id);
        for (const Id pointer : pointers) {
            if (pointer != 0) {
                release(pointer);
            }
        }
        release(id);
    }

    void releaseFile(const Inode& inode) {
        for (const Id id : inode.direct) {
            if (id != 0) {
                release(id);
            }
        }
        if (inode.single != 0) {
            releaseIndex(inode.single);
        }
        if (inode.doubly != 0) {
            const auto outside = disk.readBlock(inode.doubly);
            for (const Id id : outside) {
                if (id != 0) {
                    releaseIndex(id);
                }
            }
            release(inode.doubly);
        }
    }

    void commit(const std::vector<std::pair<Id, Inode>>& changed_inodes) {
        Bytes body;
        for (const auto& [id, storage] : changed_blocks) {
            logWrite(body, disk.dataOffset(id), storage.data(), block_size);
        }
        for (const auto& [id, inode] : changed_inodes) {
            logWrite(body, disk.inodeOffset(id), &inode, sizeof(inode));
        }
        // Log runs of changed bytes. Sparse allocations need not journal the
        // full bitmap, even when the v1 image has a large logical capacity.
        for (std::size_t i = 0; i < bitmap.size();) {
            if (bitmap[i] == disk.bitmap[i]) {
                ++i;
                continue;
            }
            const auto start = i;
            do { ++i; } while (i < bitmap.size() && bitmap[i] != disk.bitmap[i]);
            logWrite(body, offsetOf(disk.super.bitmap_start) + start, bitmap.data() + start, i - start);
        }
        disk.commitJournal(body);
        disk.counts.reset();
        for (const auto& [id, inode] : changed_inodes) {
            disk.inodes[id] = inode;
        }
        disk.bitmap.swap(bitmap);
        disk.block_hint = hint;
    }

    Impl& disk;
    Bytes bitmap;
    Id hint;
    std::unordered_map<Id, Block> changed_blocks;
};

Disk::Disk(const std::string& path, std::size_t capacity_bytes, std::size_t cache_blocks)
    : impl_(std::make_unique<Impl>(path, capacity_bytes, cache_blocks)) {}

Disk::Disk(int fd) : impl_(std::make_unique<Impl>("", 0, 0, true, fd)) {}

std::unique_ptr<const Disk> Disk::snapshot(int fd) {
    if (fd < 0) fail(EINVAL, "missing snapshot descriptor");
    return std::unique_ptr<const Disk>(new Disk(fd));
}

Disk::~Disk() = default;

// Rebuild block maps in an unpublished staging image. Directory entries reference
// inode numbers, so preserving those numbers also preserves the entire namespace.
void Disk::Impl::growInto(const std::string& staging, std::size_t capacity) const {
    if (capacity <= super.capacity_bytes) fail(EINVAL, "new capacity must be larger");
    {
        Impl dst(staging, capacity, 0);
        if (dst.inodes.size() < inodes.size()) fail(EINVAL, "smaller inode table");
        Transaction tx(dst);
        for (Id id = 0; id < inodes.size(); ++id) {
            const auto& src = inodes[id];
            if (src.kind == InodeKind::free) continue;
            auto& out = dst.inodes[id];
            out.kind = src.kind;
            out.size = checkedSize(src);
            out.reserved = src.reserved;
            const auto slots = roundUp(src.size, block_size);
            for (std::size_t i = 0; i < slots; ++i) {
                const auto block = readBlock(dataBlock(src, i));
                dst.writeExact(block.data(), block_size, dst.dataOffset(tx.ensureDataBlock(out, i)));
            }
        }
        for (const auto& [id, block] : tx.changed_blocks)
            dst.writeExact(block.data(), block_size, dst.dataOffset(id));
        dst.writeExact(dst.inodes.data(), inodes.size() * sizeof(Inode), dst.inodeOffset(root));
        dst.writeExact(tx.bitmap.data(), tx.bitmap.size(), offsetOf(dst.super.bitmap_start));
        syncFile(dst.fd);
    }
    // Reopen and walk the actual on-disk maps before publishing anything.
    Impl check(staging, 0, 0, true);
    if (check.super.capacity_bytes != capacity) fail(EIO, "migration capacity mismatch");
    for (Id id = 0; id < inodes.size(); ++id) {
        const auto& a = inodes[id];
        const auto& b = check.inodes[id];
        if (a.kind != b.kind || a.size != b.size) fail(EIO, "migration inode mismatch");
        for (std::size_t i = 0; i < roundUp(a.size, block_size); ++i) {
            const Id target = check.dataBlock(b, i);
            if (!allocated(check.bitmap, target) || readBlock(dataBlock(a, i)) != check.readBlock(target))
                fail(EIO, "migration block mismatch");
        }
    }
}

void Disk::copyImage(const std::string& source, const std::string& destination, std::size_t grow_to) {
    // Opening an existing image locks it and completes any interrupted commit.
    Impl image(source, 0, 0, true);
    std::filesystem::path target(imageName(destination));
    if (target.filename().empty()) fail(EINVAL, "missing destination filename");
    auto parent = target.parent_path();
    if (parent.empty()) parent = ".";
    target = std::filesystem::canonical(parent) / target.filename();
    struct stat present {};
    for (const auto& name : {target.string(), target.string() + std::string(journal_suffix)}) {
        if (::lstat(name.c_str(), &present) == 0) fail(EEXIST, "destination already exists");
        if (errno != ENOENT) fail(errno, "inspect destination");
    }
    auto staging = (target.parent_path() / ".tileflow-copy-XXXXXX").string();
    File copy(::mkostemp(staging.data(), O_CLOEXEC));
    if (copy.fd < 0) fail(errno, "create temporary image");
    try {
        if (grow_to) {
            image.growInto(staging, grow_to);
        } else {
            if (::ftruncate(copy.fd, image.identity.st_size) < 0) fail(errno, "size new image");
            Bytes buffer(1024 * 1024);
            for (std::uint64_t at = 0; at < image.super.capacity_bytes;) {
                const auto n = static_cast<std::size_t>(
                    std::min<std::uint64_t>(buffer.size(), image.super.capacity_bytes - at));
                image.readExact(buffer.data(), n, at);
                if (std::any_of(buffer.begin(), buffer.begin() + n, [](auto b) { return b != 0; }))
                    writeAt(copy.fd, buffer.data(), n, at);
                at += n;
            }
            syncFile(copy.fd);
        }
        if (::renameat2(AT_FDCWD, staging.c_str(), AT_FDCWD, target.c_str(), RENAME_NOREPLACE) < 0)
            fail(errno, "publish image without overwriting destination");
    } catch (...) {
        ::unlink(staging.c_str());
        throw;
    }
    syncParent(target);
}

void Disk::mkdir(const std::string& path) {
    std::lock_guard lock(impl_->mutex);
    impl_->usable();
    const auto components = splitPath(path);
    if (components.empty()) {
        return;
    }
    auto parent = impl_->parentOf(components);
    const auto entry = findEntry(parent.entries, components.back());
    if (entry != parent.entries.end()) {
        if (impl_->inodes[entry->inode].kind != InodeKind::directory) {
            fail(EEXIST, "path already exists as a file");
        }
        return;
    }
    const auto id = impl_->freeInode();
    Inode directory;
    directory.kind = InodeKind::directory;
    Impl::Transaction transaction(*impl_);
    transaction.writeEntry(parent.inode, parent.entries.size(), makeEntry(id, components.back()));
    transaction.commit({{id, directory}, {parent.id, parent.inode}});
    impl_->inode_hint = id + 1;
}

void Disk::put(const std::string& path, const Bytes& bytes) {
    std::lock_guard lock(impl_->mutex);
    impl_->usable();
    const auto components = splitPath(path);
    if (components.empty()) {
        fail(EISDIR, "write root directory");
    }
    auto parent = impl_->parentOf(components);
    const auto entry = findEntry(parent.entries, components.back());
    const auto replacing = entry != parent.entries.end();
    const auto id = replacing ? entry->inode : impl_->freeInode();
    if (impl_->inodes[id].kind == InodeKind::directory) {
        fail(EISDIR, "write directory");
    }
    const auto slots = roundUp(bytes.size(), block_size);
    if (slots > max_file_blocks) {
        fail(EFBIG, "file exceeds the inode block mapping limit");
    }
    if (slots > impl_->super.block_count - impl_->super.data_start) {
        fail(ENOSPC, "file exceeds the disk data capacity");
    }

    Inode inode;
    inode.kind = InodeKind::file;
    inode.size = bytes.size();
    Impl::Transaction transaction(*impl_);
    if (!replacing) {
        transaction.writeEntry(parent.inode, parent.entries.size(), makeEntry(id, components.back()));
    }
    std::vector<Id> data_blocks;
    data_blocks.reserve(static_cast<std::size_t>(slots));
    for (std::size_t slot = 0; slot < slots; ++slot) {
        data_blocks.push_back(transaction.ensureDataBlock(inode, slot));
    }
    if (replacing) {
        transaction.releaseFile(impl_->inodes[id]);
    }
    std::size_t offset = 0;
    for (const auto block : data_blocks) {
        const auto size = std::min(block_size, bytes.size() - offset);
        impl_->writeExact(bytes.data() + offset, size, impl_->dataOffset(block));
        offset += size;
    }
    if (replacing) {
        transaction.commit({{id, inode}});
    } else {
        transaction.commit({{id, inode}, {parent.id, parent.inode}});
        impl_->inode_hint = id + 1;
    }
}

Bytes Disk::read(const std::string& path, const char* purpose, CacheRead* receipt) const {
    std::lock_guard lock(impl_->mutex);
    impl_->usable();
    const auto id = impl_->lookup(splitPath(path));
    const auto& inode = impl_->inodes[id];
    if (inode.kind == InodeKind::directory) {
        fail(EISDIR, "read directory as a file");
    }
    Bytes bytes(impl_->checkedSize(inode));
    const auto hits = impl_->hits, misses = impl_->misses, evictions = impl_->evictions;
    impl_->readData(inode, bytes.data(), bytes.size());
    if (purpose && !bytes.empty()) {
        const auto now = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::system_clock::now().time_since_epoch()).count();
        impl_->recent.push_front({path, purpose, now, impl_->hits - hits, impl_->misses - misses,
            impl_->evictions - evictions, impl_->last_read,
            impl_->evictions == evictions ? 0 : impl_->last_evicted});
        if (impl_->recent.size() > 10) impl_->recent.pop_back();
        if (receipt) *receipt = impl_->recent.front();
    }
    return bytes;
}

bool Disk::exists(const std::string& path) const {
    std::lock_guard lock(impl_->mutex);
    impl_->usable();
    const auto components = splitPath(path);
    try {
        return impl_->resolve(components, components.size()).has_value();
    } catch (const std::system_error& error) {
        if (error.code() == std::errc::not_a_directory) {
            return false;
        }
        throw;
    }
}

std::vector<std::string> Disk::list(const std::string& path) const {
    std::lock_guard lock(impl_->mutex);
    impl_->usable();
    const auto id = impl_->lookup(splitPath(path));
    const auto entries = impl_->readDirectory(impl_->inodes[id]);
    std::vector<std::string> names;
    names.reserve(entries.size());
    for (const auto& entry : entries) {
        names.emplace_back(entry.name);
    }
    std::sort(names.begin(), names.end());
    return names;
}

void Disk::remove(const std::string& path) {
    std::lock_guard lock(impl_->mutex);
    impl_->usable();
    const auto components = splitPath(path);
    if (components.empty()) {
        fail(EBUSY, "remove root directory");
    }
    auto parent = impl_->parentOf(components);
    const auto entry = findEntry(parent.entries, components.back());
    if (entry == parent.entries.end()) {
        fail(ENOENT, "path does not exist");
    }
    const auto id = entry->inode;
    const auto& inode = impl_->inodes[id];
    if (inode.kind == InodeKind::directory && inode.size != 0) {
        fail(ENOTEMPTY, "remove nonempty directory");
    }
    Impl::Transaction transaction(*impl_);
    transaction.eraseEntry(parent.inode, parent.entries,
                           static_cast<std::size_t>(entry - parent.entries.cbegin()));
    transaction.releaseFile(inode);
    transaction.commit({{parent.id, parent.inode}, {id, Inode{}}});
    impl_->inode_hint = std::min(impl_->inode_hint, id);
}

std::vector<Id> Disk::Impl::descendants(std::vector<Id> ids) const {
    std::unordered_set<Id> seen;
    for (std::size_t i = 0; i < ids.size(); ++i) {
        const auto id = ids[i];
        if (!seen.insert(id).second) fail(EIO, "duplicate inode in directory tree");
        if (inodes[id].kind == InodeKind::directory)
            for (const auto& item : readDirectory(inodes[id])) ids.push_back(item.inode);
    }
    return ids;
}

std::size_t Disk::treeBlocks(const std::string& path) const {
    std::lock_guard lock(impl_->mutex);
    impl_->usable();
    std::size_t blocks = 0;
    for (const auto id : impl_->descendants({impl_->lookup(splitPath(path))})) {
        const auto data = roundUp(impl_->checkedSize(impl_->inodes[id]), block_size);
        blocks += data + (data > direct_slots);
        if (data > direct_slots + index_slots)
            blocks += 1 + roundUp(data - direct_slots - index_slots, index_slots);
    }
    return blocks;
}

void Disk::removeTrees(const std::string& directory, const std::vector<std::string>& names) {
    std::lock_guard lock(impl_->mutex);
    impl_->usable();
    if (names.empty()) fail(EINVAL, "empty deletion");
    const auto parent = impl_->lookup(splitPath(directory));
    auto dir = impl_->inodes[parent];
    auto entries = impl_->readDirectory(dir);
    Impl::Transaction tx(*impl_);
    std::vector<Id> roots;
    for (const auto& name : names) {
        const auto entry = findEntry(entries, name);
        if (entry == entries.end()) fail(ENOENT, "missing directory entry");
        roots.push_back(entry->inode);
        const auto pos = static_cast<std::size_t>(entry - entries.cbegin());
        tx.eraseEntry(dir, entries, pos);
        entries[pos] = entries.back();
        entries.pop_back();
    }
    std::vector<std::pair<Id, Inode>> changes{{parent, dir}};
    auto hint = impl_->inode_hint;
    for (const auto id : impl_->descendants(std::move(roots))) {
        if (id == parent || id == root) fail(EIO, "invalid directory cycle");
        tx.releaseFile(impl_->inodes[id]);
        changes.emplace_back(id, Inode{});
        hint = std::min(hint, id);
    }
    tx.commit(changes);
    impl_->inode_hint = hint;
}

DiskStats Disk::stats() const {
    std::lock_guard lock(impl_->mutex);
    impl_->usable();
    if (impl_->counts) {
        auto result = *impl_->counts;
        result.cache_hits = impl_->hits;
        result.cache_misses = impl_->misses;
        return result;
    }
    std::size_t free_blocks = 0;
    for (Id id = impl_->super.data_start; id < impl_->super.block_count; ++id) {
        free_blocks += !allocated(impl_->bitmap, id);
    }
    const auto free_inodes = std::count_if(impl_->inodes.begin(), impl_->inodes.end(),
                                         [](const Inode& inode) { return inode.kind == InodeKind::free; });
    impl_->counts = DiskStats{impl_->super.block_count - impl_->super.data_start, free_blocks,
            impl_->inodes.size(), static_cast<std::size_t>(free_inodes),
            impl_->cache_capacity, impl_->hits, impl_->misses};
    return *impl_->counts;
}

DiskCacheSnapshot Disk::cacheSnapshot(bool with_history) const {
    std::lock_guard lock(impl_->mutex);
    impl_->usable();
    DiskCacheSnapshot result{impl_->cache_capacity, impl_->hits, impl_->misses, {}, impl_->evictions, {}};
    if (with_history) result.recent.assign(impl_->recent.begin(), impl_->recent.end());
    result.blocks_mru_to_lru.reserve(impl_->lru.size());
    for (const auto& entry : impl_->lru) result.blocks_mru_to_lru.push_back(entry.first);
    return result;
}

DiskInspection Disk::inspect(const std::string& path, std::size_t offset, bool bitmap, bool all_pointers) const {
    auto& disk = *impl_;
    std::lock_guard lock(disk.mutex);
    disk.usable();
    const auto id = disk.lookup(splitPath(path));
    const auto& inode = disk.inodes[id];
    const auto& sb = disk.super;
    auto describe = [&](Id number, std::string name) -> DiskEntry {
        const auto& obj = disk.inodes[number];
        return {std::move(name), number, obj.kind == InodeKind::directory, obj.size};
    };
    DiskInspection info{};
    if (bitmap) info.bitmap = disk.bitmap;
    info.target = describe(id, path);
    info.block_size = sb.bytes_per_block;
    info.blocks = sb.block_count;
    info.inode_start = sb.inode_start;
    info.bitmap_start = sb.bitmap_start;
    info.data_start = sb.data_start;
    info.file_blocks = roundUp(disk.checkedSize(inode), block_size);
    // Read each indirect table once, under the same lock as the bitmap. Preserve
    // logical file order even when its physical blocks are scattered.
    const std::size_t limit = all_pointers ? info.file_blocks : std::min<std::uint64_t>(info.file_blocks, 32);
    info.pointers.reserve(limit);
    auto append = [&](const auto& table) {
        const auto n = std::min(limit - info.pointers.size(), table.size());
        info.pointers.insert(info.pointers.end(), table.begin(), table.begin() + n);
    };
    auto read_table = [&](Id id) {
        info.index_blocks.push_back(id);
        return disk.readBlock(id);
    };
    append(inode.direct);
    if (info.pointers.size() < limit) append(read_table(inode.single));
    if (info.pointers.size() < limit) {
        for (const Id table : read_table(inode.doubly)) {
            if (info.pointers.size() == limit) break;
            append(read_table(table));
        }
    }
    const Id bucket_size = static_cast<Id>(roundUp(sb.block_count - sb.data_start, 96));
    for (Id begin = sb.data_start; begin < sb.block_count;) {
        const Id count = std::min(bucket_size, sb.block_count - begin);
        Id used = 0;
        for (Id i = 0; i < count; ++i) used += allocated(disk.bitmap, begin + i);
        info.occupancy.push_back({begin, count, used});
        begin += count;
    }
    if (inode.kind == InodeKind::directory) {
        auto entries = disk.readDirectory(inode);
        std::sort(entries.begin(), entries.end(), [](const auto& a, const auto& b) {
            return std::strcmp(a.name, b.name) < 0;
        });
        info.entry_count = entries.size();
        const auto start = std::min(offset, entries.size());
        for (std::size_t i = start; i < std::min(start + 48, entries.size()); ++i)
            info.children.push_back(describe(entries[i].inode, entries[i].name));
    }
    return info;
}

} // namespace tileflow
