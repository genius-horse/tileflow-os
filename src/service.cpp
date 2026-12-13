#include "service.hpp"
#include "deadlock.hpp"
#include "paging.hpp"
#include "producer_consumer.hpp"
#include "base64.hpp"
#include "control_client.hpp"
#include "seams.hpp"
#include "resources.hpp"
#include "storage_cli.hpp"
#include "tileflow/disk.hpp"
#include "tileflow/worker.hpp"
#include "tileflow/scheduling.hpp"
#include <cpp-httplib/httplib.h>
#include <nlohmann/json.hpp>

#include <algorithm>
#include <array>
#include <atomic>
#include <cerrno>
#include <chrono>
#include <csignal>
#include <cstdlib>
#include <deque>
#include <iomanip>
#include <iostream>
#include <map>
#include <mutex>
#include <optional>
#include <set>
#include <sstream>
#include <thread>
#include <utility>
#include <vector>

#include <poll.h>
#include <sys/random.h>
#include <sys/wait.h>
#include <unistd.h>

namespace tileflow {
namespace {

using Json = nlohmann::json;
using Id = std::uint64_t;
using namespace std::chrono_literals;
constexpr std::size_t max_upload = 24UL * 1024 * 1024;
volatile std::sig_atomic_t stopping = 0;

void stop_signal(int) { stopping = 1; }

auto timestamp() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
}

std::string serialize(const Json& value) {
    return value.dump(-1, ' ', false, Json::error_handler_t::replace);
}

Bytes bytes(const std::string& text) { return Bytes(text.begin(), text.end()); }
std::string base(Id id) { return "/jobs/" + std::to_string(id); }
std::string tile_path(Id id, std::size_t index) {
    return base(id) + "/tiles/" + std::to_string(index) + ".png";
}

struct HttpError : std::runtime_error {
    int code;
    HttpError(int code, const std::string& message) : std::runtime_error(message), code(code) {}
};

struct Account { std::string username, role; };
struct Session {
    Account account;
    std::int64_t expires;
    std::string browser_key{}, device_label{};
    Id device = 0;
    std::int64_t last_seen = 0;
};

// Describe only the platform/browser family. Never publish the full User-Agent,
// browser grouping key, IP address or session credentials in the roster.
std::string device_label(const httplib::Request& request) {
    const auto ua = request.get_header_value("User-Agent");
    auto has = [&](const char* part) { return ua.find(part) != std::string::npos; };
    const std::string os = has("iPad") ? "iPad" : has("iPhone") ? "iPhone" :
        has("Android") ? "Android" : has("Windows") ? "Windows" :
        has("Macintosh") ? "macOS" : has("Linux") ? "Linux" : "设备";
    const auto browser = has("Edg") ? "Edge" : has("OPR/") ? "Opera" :
        has("Firefox/") || has("FxiOS/") ? "Firefox" :
        has("Chrome/") || has("CriOS/") ? "Chrome" : has("Safari/") ? "Safari" : "浏览器";
    return os + " · " + browser;
}

std::string cookie_token(const httplib::Request& request, const char* name = "tileflow_session") {
    const auto cookie = request.get_header_value("Cookie");
    const std::string key = std::string(name) + '=';
    std::size_t begin = 0;
    while (begin < cookie.size()) {
        begin = cookie.find_first_not_of(' ', begin);
        if (begin == std::string::npos) break;
        const auto end = cookie.find(';', begin);
        if (cookie.compare(begin, key.size(), key) == 0)
            return cookie.substr(begin + key.size(), end == std::string::npos ? end : end - begin - key.size());
        if (end == std::string::npos) break;
        begin = end + 1;
    }
    return {};
}

// Tab authentication is explicit and never falls back to the browser's shared
// cookies. Reject ambiguous headers even on login/metadata requests, where a
// missing bearer is allowed so a new tab can establish its first session.
bool tab_mode(const httplib::Request& request) {
    const auto markers = request.get_header_value_count("X-TileFlow-Auth");
    const auto authorizations = request.get_header_value_count("Authorization");
    if (markers == 0) {
        if (authorizations != 0) throw HttpError(401, "Bearer 登录必须使用标签页认证方式");
        return false;
    }
    if (markers != 1 || request.get_header_value("X-TileFlow-Auth") != "tab")
        throw HttpError(401, "标签页认证方式无效");
    if (authorizations > 1) throw HttpError(401, "登录凭据格式无效");
    if (authorizations == 1) {
        const auto authorization = request.get_header_value("Authorization");
        if (authorization.size() != 7 + 48 || authorization.compare(0, 7, "Bearer ") != 0 ||
            authorization.find_first_not_of("0123456789abcdef", 7) != std::string::npos)
            throw HttpError(401, "登录凭据格式无效");
    }
    return true;
}

std::string main_token(const httplib::Request& request, bool require_tab_token = true) {
    if (!tab_mode(request)) return cookie_token(request);
    if (!request.has_header("Authorization")) {
        if (require_tab_token) throw HttpError(401, "请先在当前标签页登录");
        return {};
    }
    return request.get_header_value("Authorization").substr(7);
}

std::string new_token() {
    std::array<unsigned char, 24> data{};
    for (std::size_t current = 0; current < data.size();) {
        const auto count = getrandom(data.data() + current, data.size() - current, 0);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) throw std::runtime_error("Session token generation failed");
        current += static_cast<std::size_t>(count);
    }
    std::ostringstream out;
    for (auto byte : data) out << std::hex << std::setw(2) << std::setfill('0') << int(byte);
    return out.str();
}

struct Tile {
    Rect rect;
    std::string status = "queued";
    pid_t pid = 0;
    Json attempts = Json::array();
};

struct Job {
    Id id = 0;
    std::string owner, name, op, priority, error;
    std::string status = "queued";
    std::int64_t submitted = 0, finished = 0;
    int width = 0, height = 0;
    std::size_t completed = 0;
    mutable std::optional<std::size_t> allocated_blocks;
    Json recovery = nullptr;
    bool uses_run_marker = false;
    Image image;
    std::vector<Tile> tiles;
};

struct Item { Id job; std::size_t tile; Id order; };
struct Assignment { Item item; Id attempt; };
struct Pick { Item item; SchedulingDecision decision; };
struct WorkerStop {
    Id job;
    std::size_t tile;
    pid_t pid;
    Id attempt;
    std::int64_t requested;
};
struct Slot {
    pid_t pid = 0;
    int fd = -1;
    std::optional<Assignment> work;
    std::string fault;
};

Json describe(const Job& job) {
    Json tiles = Json::array();
    for (std::size_t i = 0; i < job.tiles.size(); ++i) {
        const auto& tile = job.tiles[i];
        tiles.push_back({{"id", i}, {"x", tile.rect.x}, {"y", tile.rect.y}, {"w", tile.rect.w},
                         {"h", tile.rect.h}, {"status", tile.status}, {"pid", tile.pid},
                         {"attempts", tile.attempts}});
    }
    return {{"id", job.id}, {"owner", job.owner}, {"name", job.name}, {"op", job.op},
            {"priority", job.priority}, {"status", job.status}, {"width", job.width}, {"height", job.height},
            {"done", job.completed}, {"total", job.tiles.size()}, {"error", job.error},
            {"submitted", job.submitted}, {"finished", job.finished}, {"recovery", job.recovery},
            {"tiles", std::move(tiles)}};
}

std::uint64_t estimated_total_work(const Job& job) {
    return static_cast<std::uint64_t>(job.width) * job.height * (job.op == "blur" ? 25 : 1);
}

std::uint64_t estimated_remaining_work(const Job& job) {
    std::uint64_t work = 0;
    for (const auto& tile : job.tiles)
        if (tile.status != "done") work += static_cast<std::uint64_t>(tile.rect.w) * tile.rect.h;
    return work * (job.op == "blur" ? 25 : 1);
}

constexpr std::size_t storage_block = 4096;

std::size_t file_blocks(std::size_t bytes) {
    const auto data = (bytes + storage_block - 1) / storage_block;
    return data + (data > 12) + (data > 1036 ? 1 + (data - 1036 + 1023) / 1024 : 0);
}

// Reserve space for unfinished work, including PNG row filters and encoding
// overhead, per-file block rounding, directory entries and metadata replacement.
struct Reservation {
    std::size_t blocks = 0, inodes = 0;
    void include(const Job& job) {
        const auto png = [](int w, int h) {
            const auto raw = (std::size_t(w) * 3 + 1) * h;
            return file_blocks(raw + raw / 50 + 512);
        };
        blocks += png(job.width, job.height);
        ++inodes;
        std::size_t attempts = 0;
        for (const auto& tile : job.tiles) {
            attempts += tile.attempts.size();
            if (tile.status != "done") {
                blocks += png(tile.rect.w, tile.rect.h);
                ++inodes;
            }
        }
        blocks += file_blocks(job.tiles.size() * 260) +
                  2 * file_blocks(4096 + 512 * job.tiles.size() + 384 * attempts);
    }
};

std::size_t used_percent(const DiskStats& st) {
    return 100 * (st.total_blocks - st.free_blocks) / st.total_blocks;
}

Json read_detail(const CacheRead& read) {
    return {{"path", read.path}, {"purpose", read.purpose}, {"time", read.time},
            {"hits", read.hits}, {"misses", read.misses}, {"evictions", read.evictions},
            {"block", read.last_block}, {"victim", read.last_evicted}};
}

class Scheduler {
public:
    explicit Scheduler(Config options) :
        options_(std::move(options)), selector_(options_.policy),
        disk_(options_.disk, std::size_t(options_.disk_mib) * 1024 * 1024, options_.cache_blocks),
        slots_(options_.workers) {
        disk_.mkdir("/jobs");
        restore();
    }

    ~Scheduler() { shutdown(); }

    void start() {
        std::lock_guard lock(mutex_);
        for (auto& slot : slots_) spawn(slot);
        thread_ = std::thread([this] { run(); });
    }

    void shutdown() {
        {
            std::lock_guard lock(mutex_);
            if (closing_) return;
            closing_ = true;
        }
        if (thread_.joinable()) thread_.join();
        for (auto& slot : slots_) {
            if (slot.pid > 0) kill(slot.pid, SIGKILL);
            if (slot.fd >= 0) close(slot.fd);
            if (slot.pid > 0) {
                while (waitpid(slot.pid, nullptr, 0) < 0 && errno == EINTR) {}
            }
            slot = Slot{};
        }
        for (const auto& entry : jobs_) {
            if (active(entry.second)) checkpoint(entry.second);
        }
    }

    std::pair<Account, std::string> login(const std::string& name, const std::string& password) {
        const char* key = nullptr;
        std::string role = "user";
        if (name == "admin") { key = "TILEFLOW_ADMIN_PASSWORD"; role = "admin"; }
        else if (name == "alice") key = "TILEFLOW_ALICE_PASSWORD";
        else if (name == "bob") key = "TILEFLOW_BOB_PASSWORD";
        const char* configured = key ? std::getenv(key) : nullptr;
        if (!key || password != (configured ? std::string(configured) : name + "-demo"))
            throw HttpError(401, "用户名或密码不正确");
        return create_session(Account{name, role}, timestamp() + 8 * 60 * 60 * 1000);
    }

    std::pair<Account, std::string> quick_login(const std::string& name, std::int64_t expires_at) {
        if (name != "alice" && name != "bob" && name != "admin") throw HttpError(400, "未知账号");
        return create_session(Account{name, name == "admin" ? "admin" : "user"}, expires_at);
    }

    std::pair<Account, std::string> fork_session(const httplib::Request& request) {
        if (!tab_mode(request)) throw HttpError(401, "请使用当前标签页的登录凭据");
        const auto token = main_token(request);
        std::lock_guard lock(mutex_);
        const auto found = sessions_.find(token);
        if (found == sessions_.end() || found->second.expires <= timestamp()) throw HttpError(401, "请先登录");
        // The old token remains usable by its original document. A restored or
        // duplicated tab gets independent revocation, without extending its TTL.
        const auto account = found->second.account;
        const auto expires = found->second.expires;
        return create_session_locked(account, expires);
    }

    std::int64_t session_expiry(const std::string& token) {
        std::lock_guard lock(mutex_);
        const auto found = sessions_.find(token);
        if (found == sessions_.end() || found->second.expires <= timestamp()) throw HttpError(401, "请先登录");
        return found->second.expires;
    }

    Account identify(const httplib::Request& request) {
        const auto token = main_token(request);
        std::lock_guard lock(mutex_);
        const auto it = sessions_.find(token);
        if (it == sessions_.end() || it->second.expires <= timestamp()) throw HttpError(401, "请先登录");
        return it->second.account;
    }

    // The dashboard's regular state poll doubles as a heartbeat. A valid
    // eight-hour login alone does not imply that a page is still open.
    Json presence(const httplib::Request& request, bool leave = false) {
        const auto token = main_token(request);
        const auto key = request.get_header_value("X-TileFlow-Browser");
        if (!tab_mode(request)) throw HttpError(401, "请使用标签页登录");
        std::lock_guard lock(mutex_);
        const auto now = timestamp();
        const auto it = sessions_.find(token);
        if (it == sessions_.end() || it->second.expires <= now) throw HttpError(401, "请先登录");
        auto& current = it->second;
        if (leave) {
            current.last_seen = 0;
            return {{"status", "ok"}};
        }
        if (key.size() != 32 || key.find_first_not_of("0123456789abcdef") != std::string::npos)
            throw HttpError(400, "浏览器标识无效");
        if (current.browser_key != key) {
            current.device = 0;
            for (const auto& pair : sessions_) {
                if (pair.second.browser_key == key && pair.second.expires > now) {
                    current.device = pair.second.device;
                    break;
                }
            }
            if (!current.device) current.device = next_device_++;
            current.browser_key = key;
            current.device_label = device_label(request);
        }
        current.last_seen = now;
        Json online = Json::array();
        for (const auto& [id, session] : sessions_) {
            // Background browser timers can be throttled to once per minute.
            if (session.expires <= now || session.last_seen <= now - 75000) continue;
            online.push_back({{"username", session.account.username}, {"role", session.account.role},
                {"device", session.device}, {"label", session.device_label}, {"current", id == token}});
        }
        return online;
    }

    void logout(const httplib::Request& request, bool allow_new_tab = false) {
        const auto token = main_token(request, !allow_new_tab);
        std::lock_guard lock(mutex_);
        sessions_.erase(token);
    }

    Id submit(const Account& user, const std::string& name, std::string op, std::string priority,
              const Bytes& input) {
        if (!supported_operation(op) || (priority != "high" && priority != "normal"))
            throw HttpError(400, "请选择有效的操作和优先级");
        const bool jpeg = input.size() >= 3 && input[0] == 0xff && input[1] == 0xd8 && input[2] == 0xff;
        const std::array<std::uint8_t, 8> png{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a};
        if (!jpeg && (input.size() < png.size() || !std::equal(png.begin(), png.end(), input.begin())))
            throw HttpError(415, "请选择有效的 JPEG 或 PNG 图像");
        if (input.size() > max_upload) throw HttpError(413, "图像文件不能超过 24 MiB");
        Image source;
        try { source = decode(input); }
        catch (const std::exception&) { throw HttpError(400, "图像无法解码或尺寸超过限制"); }

        std::lock_guard lock(mutex_);
        if (std::count_if(jobs_.begin(), jobs_.end(), [](const auto& entry) { return active(entry.second); }) >= 8)
            throw HttpError(429, "已有八个未完成作业，请稍后再提交");
        Job job;
        job.id = next_job_;
        job.owner = user.username;
        job.name = name.empty() ? "image" : name.substr(0, 160);
        job.op = std::move(op);
        job.priority = std::move(priority);
        job.submitted = timestamp();
        job.width = source.width;
        job.height = source.height;
        job.image = std::move(source);
        for (const auto rect : split(job.width, job.height, options_.tile_size)) job.tiles.push_back(Tile{rect});
        const auto space = disk_.stats();
        if (used_percent(space) >= 95)
            throw HttpError(507, "数据块使用率已达 95%，请先在任务管理中释放空间");
        Reservation need;
        need.include(job);
        need.blocks += file_blocks(input.size()) + 5; // source, marker, job and parent directories
        need.inodes += 5; // job, tiles, source, active, manifest
        for (const auto& [id, pending] : jobs_)
            if (active(pending)) need.include(pending);
        if (need.blocks > space.free_blocks || need.inodes > space.free_inodes)
            throw HttpError(507, "空间不足以保存原图、图块和结果，请清理历史任务或换用较小图片");
        ++next_job_;
        const auto path = base(job.id);
        try {
            disk_.mkdir(path);
            disk_.mkdir(path + "/tiles");
            disk_.put(path + "/source", input);
            // Removing this preallocated file can record failure even on a full image.
            disk_.put(path + "/active", Bytes(4096));
            job.uses_run_marker = true;
            persist(job);
        } catch (const std::exception& e) {
            for (const auto& suffix : {"/meta.json", "/active", "/source", "/tiles", ""}) {
                try { if (disk_.exists(path + suffix)) disk_.remove(path + suffix); }
                catch (const std::exception&) {}
            }
            throw HttpError(507, std::string("镜像无法保存作业: ") + e.what());
        }
        const Id id = job.id;
        jobs_.emplace(id, std::move(job));
        const auto& saved = jobs_.at(id);
        event("submitted", id, 0, 0, 0, saved.priority == "high" ? "高优先级作业已入队" : "普通作业已入队");
        for (std::size_t i = 0; i < saved.tiles.size(); ++i) enqueue(id, i);
        return id;
    }

    Json delete_jobs(const Account& user, const Json& body) {
        std::lock_guard lock(mutex_);
        if (body.at("epoch") != state_epoch_) throw HttpError(409, "服务已重启，请刷新后重新选择任务");
        const auto& ids = body.at("ids");
        if (!ids.is_array() || ids.empty()) throw HttpError(400, "请先选择任务");
        std::set<Id> selected;
        std::vector<std::string> names;
        for (const auto& value : ids) {
            if (!value.is_number_unsigned() || !selected.insert(value.get<Id>()).second)
                throw HttpError(400, "任务编号无效或重复");
            const auto& job = visible_job(user, value.get<Id>());
            if (!deletable(job)) throw HttpError(409, "任务尚未结束，不能删除");
            names.push_back(std::to_string(job.id));
        }
        const auto before = disk_.stats();
        disk_.removeTrees("/jobs", names);
        for (const auto id : selected) jobs_.erase(id);
        events_.erase(std::remove_if(events_.begin(), events_.end(), [&](const Json& entry) {
            return selected.count(entry.at("job").get<Id>()) != 0;
        }), events_.end());
        // A pre-delete cursor must rebuild its job map even for ordinary users.
        last_delete_ = next_event_;
        event("jobs_deleted", 0, 0, 0, 0, "已删除 " + std::to_string(names.size()) + " 个历史任务");
        const auto after = disk_.stats();
        return {{"deleted", selected.size()}, {"freed_blocks", after.free_blocks - before.free_blocks},
                {"freed_inodes", after.free_inodes - before.free_inodes}};
    }

    Json state(const Account& user, Id since, bool delta = false, const std::string& epoch = {}, bool monitor = false) {
        std::lock_guard lock(mutex_);
        Json jobs = Json::array(), workers = Json::array(), log = Json::array();
        const bool admin = user.role == "admin";
        const Id last = next_event_ - 1;
        const bool incremental = delta && epoch == state_epoch_ && since >= last_delete_ && since <= last &&
            (events_.empty() || since >= events_.front().at("seq").get<Id>() - 1);
        // A full opt-in response must also let the browser rebuild its event
        // history after a restart, a sequence gap, or a future sequence number.
        const Id event_since = delta && !incremental ? 0 : since;
        std::set<Id> changed;
        if (event_since < last) for (const auto& item : events_) {
            if (item.at("seq").get<Id>() <= event_since) continue;
            const auto id = item.at("job").get<Id>();
            const auto job = jobs_.find(id);
            if (admin || (id && job != jobs_.end() && job->second.owner == user.username)) {
                log.push_back(item);
                if (!admin) log.back().erase("queue_before");
                if (incremental && id) changed.insert(id);
            }
        }
        for (auto it = jobs_.rbegin(); it != jobs_.rend(); ++it)
            if ((admin || it->second.owner == user.username) &&
                (!incremental || active(it->second) || changed.count(it->first))) {
                auto row = describe(it->second);
                const auto& job = it->second;
                if (!job.allocated_blocks) job.allocated_blocks = disk_.treeBlocks(base(job.id));
                row["allocated_blocks"] = *job.allocated_blocks;
                row["deletable"] = deletable(job);
                row["estimated_total_work"] = estimated_total_work(it->second);
                row["estimated_remaining_work"] = estimated_remaining_work(it->second);
                row["feedback_level"] = selector_.level(it->first);
                jobs.push_back(std::move(row));
            }
        Json queues = {{"high", Json::array()}, {"normal", Json::array()}};
        const auto st = disk_.stats();
        Json storage = nullptr;
        if (admin) {
            for (std::size_t index = 0; index < slots_.size(); ++index) {
                const auto& slot = slots_[index];
                workers.push_back({{"slot", index + 1}, {"pid", slot.pid},
                                   {"job", slot.work ? Json(slot.work->item.job) : Json(nullptr)},
                                   {"tile", slot.work ? Json(slot.work->item.tile) : Json(nullptr)}});
            }
            for (const auto& item : high_) queues["high"].push_back({{"job", item.job}, {"tile", item.tile}});
            for (const auto& item : normal_) queues["normal"].push_back({{"job", item.job}, {"tile", item.tile}});
            storage = {{"main_pid", ::getpid()}, {"image_bytes", image_bytes_},
                       {"total_blocks", st.total_blocks}, {"free_blocks", st.free_blocks},
                       {"total_inodes", st.total_inodes}, {"free_inodes", st.free_inodes},
                       {"cache_capacity", st.cache_capacity}, {"cache_hits", st.cache_hits},
                       {"cache_misses", st.cache_misses}};
        }
        Json result{{"user", {{"username", user.username}, {"role", user.role}}}, {"jobs", std::move(jobs)},
                {"workers", std::move(workers)}, {"queues", std::move(queues)}, {"disk", std::move(storage)},
                {"events", std::move(log)}, {"last_seq", last}, {"server_time", timestamp()},
                {"policy", options_.policy}, {"demo_delay_ms", options_.delay_ms}};
        result["schedule_notices"] = schedule_notices(user, result.at("server_time").get<std::int64_t>());
        if (admin && monitor) {
            const auto snapshot = disk_.cacheSnapshot(true);
            Json reads = Json::array();
            for (const auto& read : snapshot.recent) reads.push_back(read_detail(read));
            const auto& ids = snapshot.blocks_mru_to_lru;
            const auto shown = std::min<std::size_t>(ids.size(), 64);
            result["cache_live"] = {{"capacity", snapshot.capacity}, {"occupied", ids.size()},
                {"blocks", std::vector<std::uint32_t>(ids.begin(), ids.begin() + shown)},
                {"hits", snapshot.hits}, {"misses", snapshot.misses}, {"evictions", snapshot.evictions},
                {"reads", std::move(reads)}};
        }
        const auto percent = used_percent(st);
        result["capacity"] = {{"percent", percent}, {"free_blocks", st.free_blocks},
                              {"data_blocks", st.total_blocks}, {"block_size", storage_block},
                              {"level", percent >= 95 ? "critical" : percent >= 80 ? "warning" : "normal"}};
        if (delta) {
            result["state_epoch"] = state_epoch_;
            result["jobs_delta"] = incremental;
        }
        return result;
    }

    Json set_policy(const Account& user, const std::string& policy) {
        if (user.role != "admin") throw HttpError(403, "需要管理员权限");
        if (!scheduling_policy(policy)) throw HttpError(400, "不支持的调度策略");
        std::lock_guard lock(mutex_);
        const auto previous = options_.policy;
        options_.policy = policy;
        selector_.reset(policy);
        event("policy_changed", 0, 0, 0, 0, "已切换图块派发策略，正在执行的图块继续完成");
        events_.back()["policy"] = policy;
        events_.back()["previous_policy"] = previous;
        return {{"policy", policy}};
    }

    Json control_summary(const Account& user) {
        if (user.role != "admin") throw HttpError(403, "需要管理员权限");
        std::lock_guard lock(mutex_);
        Json jobs = Json::array(), workers = Json::array();
        // Minting a management session must not construct all tile histories or
        // grow without bound as completed jobs accumulate in the disk image.
        constexpr std::size_t summary_limit = 64;
        for (auto it = jobs_.rbegin(); it != jobs_.rend() && jobs.size() < summary_limit; ++it) {
            const auto& job = it->second;
            Json recovery = nullptr;
            if (job.recovery.is_object()) {
                recovery = Json::object();
                for (const auto* field : {"time", "retained_tiles", "missing_tiles", "interrupted_attempts"})
                    if (job.recovery.contains(field) && job.recovery[field].is_number_integer())
                        recovery[field] = job.recovery[field];
            }
            jobs.push_back({{"id", job.id}, {"name", job.name}, {"status", job.status},
                            {"done", job.completed}, {"total", job.tiles.size()},
                            {"recovery", std::move(recovery)}});
        }
        for (const auto& slot : slots_) {
            workers.push_back({{"pid", slot.pid},
                               {"job", slot.work ? Json(slot.work->item.job) : Json(nullptr)},
                               {"tile", slot.work ? Json(slot.work->item.tile) : Json(nullptr)}});
        }
        return {{"jobs", std::move(jobs)}, {"workers", std::move(workers)},
                {"total_jobs", jobs_.size()}, {"truncated", jobs_.size() > summary_limit},
                {"server_time", timestamp()}};
    }

    Json reread(const Account& user, Id id, std::size_t index) {
        if (user.role != "admin") throw HttpError(403, "需要管理员权限");
        std::lock_guard lock(mutex_);
        const auto& job = visible_job(user, id);
        if (index >= job.tiles.size() || job.tiles[index].status != "done")
            throw HttpError(409, "请选择已完成的图块");
        CacheRead receipt{};
        disk_.read(tile_path(id, index), "reread", &receipt);
        return read_detail(receipt);
    }

    Bytes file(const Account& user, Id id, const std::string& kind, std::size_t index = 0, bool preview = false) {
        std::lock_guard lock(mutex_);
        const auto& job = visible_job(user, id);
        if (kind == "source") return disk_.read(base(id) + "/source", preview ? "preview" : "source");
        if (kind == "result" && job.status == "done") return disk_.read(base(id) + "/final.png", preview ? "preview" : "download");
        if (kind == "tile" && index < job.tiles.size() && job.tiles[index].status == "done")
            return disk_.read(tile_path(id, index), preview ? "preview" : "tile");
        throw HttpError(404, "图像尚不可用");
    }

    Json verify(const Account& user, Id id) {
        std::string operation;
        {
            std::lock_guard lock(mutex_);
            const auto& job = visible_job(user, id);
            if (job.status != "done") throw HttpError(409, "请等作业完成后再核验");
            operation = job.op;
        }
        // Completed files are immutable and Disk serializes each read internally.
        const auto input = decode(disk_.read(base(id) + "/source", "verify"));
        const auto reference = transform(input, 0, 0, input.width, input.height, operation);
        const auto actual = decode(disk_.read(base(id) + "/final.png", "verify"));
        const bool same_size = reference.width == actual.width && reference.height == actual.height;
        Json result = {{"job", id}, {"op", operation}, {"width", reference.width}, {"height", reference.height},
                       {"result_width", actual.width}, {"result_height", actual.height},
                       {"dimensions_match", same_size}, {"total_pixels", reference.rgb.size() / 3},
                       {"different_pixels", nullptr}, {"max_delta", nullptr}, {"equal", false}};
        if (same_size) {
            std::size_t different = 0;
            int largest = 0;
            for (std::size_t i = 0; i < reference.rgb.size(); i += 3) {
                int delta = 0;
                for (std::size_t c = i; c < i + 3; ++c)
                    delta = std::max(delta, std::abs(int(reference.rgb[c]) - int(actual.rgb[c])));
                different += delta != 0;
                largest = std::max(largest, delta);
            }
            result["different_pixels"] = different;
            result["max_delta"] = largest;
            result["equal"] = different == 0;
        }
        return result;
    }

    Json seams(const Account& user, Id id) {
        std::vector<Rect> tiles;
        {
            std::lock_guard lock(mutex_);
            const auto& job = visible_job(user, id);
            if (job.op != "blur") throw HttpError(400, "接缝实验仅支持高斯模糊作业");
            if (job.status != "done") throw HttpError(409, "请等作业完成后再运行接缝实验");
            tiles.reserve(job.tiles.size());
            for (const auto& tile : job.tiles) tiles.push_back(tile.rect);
        }
        // Completed job files are immutable. Keep decoding and filtering off
        // the scheduler lock and bound concurrent full-resolution analyses.
        std::unique_lock experiment(seams_mutex_, std::try_to_lock);
        if (!experiment.owns_lock()) throw HttpError(409, "另一项接缝实验正在运行");
        const auto input = decode(disk_.read(base(id) + "/source", "seams"));
        const auto actual = decode(disk_.read(base(id) + "/final.png", "seams"));
        if (actual.width != input.width || actual.height != input.height)
            throw HttpError(409, "保存的结果与原图尺寸不同");
        auto result = compare_blur_seams(input, actual, tiles);
        return {{"width", input.width}, {"height", input.height}, {"total_pixels", input.rgb.size() / 3},
                {"actual_different", result.actual_different}, {"actual_max_delta", result.actual_max_delta},
                {"without_halo_different", result.without_halo_different},
                {"without_halo_max_delta", result.without_halo_max_delta},
                {"heatmap_png_base64", std::move(result.heatmap_png_base64)}};
    }

    Json inspect(const Account& user, const std::string& path, std::size_t offset, bool bitmap, bool all_pointers) {
        if (user.role != "admin") throw HttpError(403, "需要管理员权限");
        DiskInspection view;
        try {
            view = disk_.inspect(path, offset, bitmap, all_pointers);
        } catch (const std::system_error& e) {
            if (e.code().value() == ENOENT || e.code().value() == ENOTDIR)
                throw HttpError(404, "镜像内未找到此路径");
            if (e.code().value() == EINVAL || e.code().value() == ENAMETOOLONG)
                throw HttpError(400, "镜像路径无效");
            throw;
        }
        const auto entry = [](const DiskEntry& file) -> Json {
            return {{"name", file.name}, {"inode", file.inode}, {"bytes", file.bytes},
                    {"directory", file.directory}};
        };
        Json children = Json::array(), buckets = Json::array();
        for (const auto& child : view.children) children.push_back(entry(child));
        for (const auto& b : view.occupancy) buckets.push_back({b.first, b.count, b.used});
        Json data = {{"target", entry(view.target)}, {"block_size", view.block_size}, {"blocks", view.blocks},
                {"inode_start", view.inode_start}, {"bitmap_start", view.bitmap_start},
                {"data_start", view.data_start}, {"file_blocks", view.file_blocks},
                {"pointers", view.pointers}, {"occupancy", std::move(buckets)},
                {"entry_count", view.entry_count}, {"children", std::move(children)}};
        if (all_pointers) data["index_blocks"] = view.index_blocks;
        if (bitmap) data["bitmap"] = base64(view.bitmap);
        return data;
    }

    void terminate(const Account& user, pid_t pid) {
        if (user.role != "admin") throw HttpError(403, "需要管理员权限");
        std::lock_guard lock(mutex_);
        for (auto& slot : slots_) {
            if (pid <= 0 || slot.pid != pid || !slot.work || !slot.fault.empty()) continue;
            if (kill(pid, SIGKILL) < 0) break;
            slot.fault = "管理员已终止进程 (SIGKILL)";
            const auto& work = *slot.work;
            // Keep the actual assignment at the instant of the accepted stop.
            // It can differ from the assignment displayed in the dialog.
            stops_.push_front({work.item.job, work.item.tile, pid, work.attempt, timestamp()});
            if (stops_.size() > 32) stops_.pop_back();
            return;
        }
        throw HttpError(409, "该进程已退出或当前没有执行中的图块");
    }

private:
    // A snapshot, independent of the per-user event cursor. A tab joining late
    // can explain a stall without receiving another account's jobs or events.
    Json schedule_notices(const Account& user, std::int64_t now) const {
        constexpr std::int64_t retention = 12000;
        Json high = Json::array(), stops = Json::array();
        const auto visible = [&](const Job& job) {
            return user.role == "admin" || job.owner == user.username;
        };
        for (auto it = jobs_.rbegin(); it != jobs_.rend(); ++it) {
            const auto& job = it->second;
            if (job.priority != "high" || (!active(job) && now - job.finished >= retention)) continue;
            // A job may retain "running" while the scheduler works on another job.
            const bool working = std::any_of(slots_.begin(), slots_.end(), [&](const Slot& slot) {
                return slot.work && slot.work->item.job == job.id;
            });
            Json entry{{"status", active(job) ? (working ? "running" : "queued") : job.status},
                       {"admin", job.owner == "admin"}, {"time", job.submitted}};
            if (visible(job)) entry["job"] = job.id;
            high.push_back(std::move(entry));
        }
        for (const auto& stop : stops_) {
            const auto found = jobs_.find(stop.job);
            if (found == jobs_.end()) continue;
            const auto& job = found->second;
            const auto& tile = job.tiles.at(stop.tile);
            const auto& last = tile.attempts.back();
            const bool retried = last.at("attempt").get<Id>() != stop.attempt;
            std::string status = tile.status;
            // The original result may have reached the server before process exit.
            if (status == "done") status = retried ? "recovered" : "committed";
            else if (job.status == "failed") status = "failed";
            else if (status == "running" && !retried) status = "stopping";
            if (status == "recovered" || status == "committed" || status == "failed") {
                const auto end = last.at("end").is_number() ? last.at("end").get<std::int64_t>() : job.finished;
                if (now - end >= retention) continue;
            }
            Json entry{{"status", status}, {"time", stop.requested}};
            if (visible(job)) {
                entry["job"] = stop.job;
                entry["tile"] = stop.tile;
                entry["pid"] = stop.pid;
            }
            stops.push_back(std::move(entry));
        }
        return {{"high", std::move(high)}, {"stops", std::move(stops)}};
    }

    std::pair<Account, std::string> create_session(Account account, std::int64_t expires_at) {
        std::lock_guard lock(mutex_);
        return create_session_locked(std::move(account), expires_at);
    }

    // The caller holds mutex_; this also permits an atomic authenticated fork.
    std::pair<Account, std::string> create_session_locked(Account account, std::int64_t expires_at) {
        const auto token = new_token();
        const auto now = timestamp();
        if (expires_at <= now) throw HttpError(401, "登录授权已过期，请使用密码登录");
        for (auto it = sessions_.begin(); it != sessions_.end();) {
            if (it->second.expires <= now) it = sessions_.erase(it);
            else ++it;
        }
        if (sessions_.size() >= 256) throw HttpError(503, "会话数量已达上限");
        sessions_.emplace(token, Session{account, expires_at});
        return {std::move(account), token};
    }

    // The caller holds mutex_ while accessing the returned job.
    const Job& visible_job(const Account& user, Id id) const {
        const auto it = jobs_.find(id);
        if (it == jobs_.end() || (user.role != "admin" && it->second.owner != user.username))
            throw HttpError(404, "找不到作业");
        return it->second;
    }

    static bool active(const Job& job) { return job.status == "queued" || job.status == "running"; }

    bool deletable(const Job& job) const {
        return (job.status == "done" || job.status == "failed") &&
            std::none_of(slots_.begin(), slots_.end(), [&](const Slot& slot) {
                return slot.work && slot.work->item.job == job.id;
            });
    }

    void persist(const Job& job) {
        job.allocated_blocks.reset();
        auto snapshot = describe(job);
        snapshot["uses_run_marker"] = job.uses_run_marker;
        disk_.put(base(job.id) + "/meta.json", bytes(serialize(snapshot)));
    }

    void release_marker(const Job& job) {
        const auto path = base(job.id) + "/active";
        try {
            if (job.uses_run_marker && disk_.exists(path)) disk_.remove(path);
        } catch (const std::exception& e) {
            std::cerr << "Job " << job.id << " terminal marker: " << e.what() << '\n';
        }
    }

    void checkpoint(const Job& job) {
        try { persist(job); }
        catch (const std::exception& e) { std::cerr << "Job " << job.id << " metadata: " << e.what() << '\n'; }
    }

    void restore() {
        for (const auto& folder : disk_.list("/jobs")) {
            if (folder.empty() || folder.find_first_not_of("0123456789") != std::string::npos) continue;
            const auto id = static_cast<Id>(std::stoull(folder));
            next_job_ = std::max(next_job_, id + 1);
            if (!disk_.exists(base(id) + "/meta.json")) {
                // Submission publishes its manifest last. A crash before that point
                // can leave the uploaded source occupying disk without an accepted job.
                const auto path = base(id);
                const auto remnants = disk_.list(path);
                if (std::all_of(remnants.begin(), remnants.end(), [](const auto& name) {
                        return name == "source" || name == "tiles" || name == "active";
                    }) && (!disk_.exists(path + "/tiles") || disk_.list(path + "/tiles").empty())) {
                    for (const auto& name : remnants) disk_.remove(path + "/" + name);
                    disk_.remove(path);
                } else {
                    std::cerr << "Job " << id << " has files but no manifest; retained image data\n";
                }
                continue;
            }
            const auto raw = disk_.read(base(id) + "/meta.json", "recover");
            const auto snapshot = Json::parse(raw);
            Job job;
            job.id = id;
            job.owner = snapshot.at("owner");
            job.name = snapshot.at("name");
            job.op = snapshot.at("op");
            job.priority = snapshot.at("priority");
            job.status = snapshot.at("status");
            job.error = snapshot.at("error");
            job.submitted = snapshot.at("submitted");
            job.finished = snapshot.at("finished");
            job.width = snapshot.at("width");
            job.height = snapshot.at("height");
            job.recovery = snapshot.value("recovery", Json(nullptr));
            job.uses_run_marker = snapshot.value("uses_run_marker", false);
            const bool has_final = disk_.exists(base(id) + "/final.png");
            if (job.uses_run_marker && active(job) && !has_final && !disk_.exists(base(id) + "/active")) {
                job.status = "failed";
                job.finished = timestamp();
                job.error = "作业已在上次运行时终止，镜像未能保存最后的错误详情";
            }
            std::size_t interrupted = 0;
            // Persist this boundary even after retries replace the current tile state.
            std::string boundary;
            for (const auto& record : snapshot.at("tiles")) {
                Tile tile{{record.at("x"), record.at("y"), record.at("w"), record.at("h")}};
                tile.attempts = record.at("attempts");
                const bool committed = disk_.exists(tile_path(id, job.tiles.size()));
                boundary.push_back(committed ? 'R' : 'W');
                for (auto& attempt : tile.attempts) {
                    next_attempt_ = std::max(next_attempt_, attempt.at("attempt").get<Id>() + 1);
                    if (attempt.at("status") == "running") {
                        attempt["end"] = timestamp();
                        attempt["end_observed_on_restart"] = true;
                        if (committed && &attempt == &tile.attempts.back()) {
                            // The PNG transaction committed before the manifest checkpoint.
                            attempt["status"] = "done";
                        } else {
                            attempt["status"] = "failed";
                            attempt["reason"] = "server_restart";
                            attempt["error"] = "服务重启时未发现该次派发的图块结果";
                            boundary.back() = 'I';
                            ++interrupted;
                        }
                    }
                }
                if (committed) {
                    tile.status = "done";
                    tile.pid = record.at("pid");
                    ++job.completed;
                } else if (job.status == "failed") {
                    tile.status = "failed";
                    tile.pid = record.at("pid");
                }
                job.tiles.push_back(std::move(tile));
            }
            if (active(job)) {
                job.recovery = {{"time", timestamp()}, {"retained_tiles", job.completed},
                                {"missing_tiles", job.tiles.size() - job.completed},
                                {"interrupted_attempts", interrupted},
                                {"tile_map", boundary}, {"pid", ::getpid()}};
                event("job_recovered", id, 0, 0, 0, "已从镜像恢复进度，只调度缺少结果的图块");
                events_.back().update(job.recovery);
            }
            if (has_final) {
                job.status = "done";
                if (!job.finished) job.finished = timestamp();
                release_marker(job);
                if (snapshot.at("status") != "done") checkpoint(job);
            } else if (active(job)) {
                job.status = "queued";
                if (job.completed == job.tiles.size()) finalize(job);
                else {
                    try { job.image = decode(disk_.read(base(id) + "/source", "recover")); }
                    catch (const std::exception& e) { mark_failed(job, std::string("读取原图失败: ") + e.what()); }
                }
            } else if (snapshot.at("status") != job.status || interrupted) {
                checkpoint(job);
            }
            jobs_.emplace(id, std::move(job));
        }
        for (const auto& [id, job] : jobs_) {
            if (!active(job)) continue;
            for (std::size_t i = 0; i < job.tiles.size(); ++i)
                if (job.tiles[i].status == "queued") enqueue(id, i);
        }
    }

    void enqueue(Id id, std::size_t i) {
        auto& queue = jobs_.at(id).priority == "high" ? high_ : normal_;
        queue.push_back({id, i, next_order_++});
    }

    std::optional<Pick> next_item() {
        if (high_.empty() && normal_.empty()) return {};
        std::map<Id, SchedulingCandidate> ready;
        for (const auto* queue : {&high_, &normal_}) for (const auto& item : *queue) {
            auto found = ready.find(item.job);
            if (found == ready.end()) {
                const auto& job = jobs_.at(item.job);
                found = ready.emplace(item.job, SchedulingCandidate{item.job, item.order,
                    estimated_total_work(job), estimated_remaining_work(job), 0, job.priority == "high"}).first;
            }
            found->second.order = std::min(found->second.order, item.order);
            ++found->second.queued_tiles;
        }
        std::vector<SchedulingCandidate> candidates;
        for (const auto& entry : ready) candidates.push_back(entry.second);
        const auto decision = selector_.select(std::move(candidates));
        if (!decision) return {};
        auto& queue = jobs_.at(decision->job).priority == "high" ? high_ : normal_;
        const auto found = std::find_if(queue.begin(), queue.end(), [&](const auto& item) { return item.job == decision->job; });
        if (found == queue.end()) throw std::logic_error("selector chose a job without queued work");
        const Item item = *found;
        queue.erase(found);
        return Pick{item, *decision};
    }

    void event(const char* type, Id job, std::size_t tile, pid_t pid, Id attempt, const std::string& message) {
        events_.push_back({{"seq", next_event_++}, {"time", timestamp()}, {"type", type}, {"job", job},
                           {"tile", tile}, {"pid", pid}, {"attempt", attempt}, {"message", message}});
        if (events_.size() > 4096) events_.pop_front();
    }

    void spawn(Slot& slot) {
        const auto child = spawn_worker(options_.executable);
        slot = Slot{child.pid, child.fd, {}, {}};
        event("worker_spawn", 0, 0, slot.pid, 0, "工作进程已启动");
    }

    void dispatch() {
        for (auto& slot : slots_) {
            if (slot.work || slot.pid <= 0 || !slot.fault.empty()) continue;
            const auto high_count = high_.size(), normal_count = normal_.size();
            const auto previous_selector = selector_;
            const auto picked = next_item();
            if (!picked) break;
            const auto& item = picked->item;
            auto& job = jobs_.at(item.job);
            auto& tile = job.tiles.at(item.tile);
            const Id attempt = next_attempt_++;
            tile.status = "running";
            tile.pid = slot.pid;
            tile.attempts.push_back({{"attempt", attempt}, {"pid", slot.pid}, {"start", timestamp()},
                                     {"end", nullptr}, {"status", "running"}, {"error", ""}});
            job.status = "running";
            try {
                // A worker may execute only after its PID and attempt ID are durable.
                persist(job);
            } catch (const std::exception& e) {
                selector_ = previous_selector;
                tile.attempts.erase(tile.attempts.end() - 1);
                tile.status = "failed";
                tile.pid = 0;
                mark_failed(job, std::string("无法记录下一次图块派发: ") + e.what());
                continue;
            }
            slot.work = Assignment{item, attempt};
            event("dispatch", job.id, item.tile, slot.pid, attempt, "已派发图块");
            events_.back()["queue_before"] = {{"high", high_count}, {"normal", normal_count}};
            events_.back()["policy"] = options_.policy;
            events_.back()["priority"] = job.priority;
            const auto& decision = picked->decision;
            events_.back()["decision"] = {{"rule", decision.rule}, {"total_work", decision.total_work},
                {"remaining_work", decision.remaining_work}, {"level", decision.level},
                {"quantum", decision.quantum}, {"boost_epoch", decision.boost_epoch}};
            if (!send_work(slot.fd, make_work(job.image, tile.rect, job.op, attempt, options_.delay_ms))) {
                slot.fault = "派发失败，工作进程通信已关闭";
                kill(slot.pid, SIGKILL);
            }
        }
    }

    void mark_failed(Job& job, const std::string& message) {
        selector_.forget(job.id);
        release_marker(job);
        job.status = "failed";
        job.finished = timestamp();
        job.error = message;
        job.image = Image{};
        const auto other_job = [&job](const Item& i) { return i.job == job.id; };
        high_.erase(std::remove_if(high_.begin(), high_.end(), other_job), high_.end());
        normal_.erase(std::remove_if(normal_.begin(), normal_.end(), other_job), normal_.end());
        for (auto& tile : job.tiles) if (tile.status == "queued") tile.status = "failed";
        event("job_failed", job.id, 0, 0, 0, message);
        checkpoint(job);
    }

    void finalize(Job& job) {
        try {
            Image full{job.width, job.height, Bytes(static_cast<std::size_t>(job.width) * job.height * 3)};
            for (std::size_t i = 0; i < job.tiles.size(); ++i)
                paste(full, job.tiles[i].rect, decode(disk_.read(tile_path(job.id, i), "assemble")));
            disk_.put(base(job.id) + "/final.png", encode(full));
            release_marker(job);
            job.status = "done";
            selector_.forget(job.id);
            job.finished = timestamp();
            job.image = Image{};
            event("job_done", job.id, 0, 0, 0, "所有图块已提交，最终图像可下载");
            checkpoint(job);
        } catch (const std::exception& e) {
            mark_failed(job, std::string("保存最终图像失败: ") + e.what());
        }
    }

    void complete(Slot& slot, Result result) {
        if (!slot.work || result.attempt != slot.work->attempt) return;
        const auto assignment = *slot.work;
        slot.work.reset();
        auto& job = jobs_.at(assignment.item.job);
        auto& tile = job.tiles.at(assignment.item.tile);
        auto& trace = tile.attempts.back();
        trace["end"] = timestamp();
        try {
            if (!active(job)) throw std::runtime_error("作业已终止");
            if (!result.error.empty()) throw std::runtime_error(result.error);
            if (result.image.width != tile.rect.w || result.image.height != tile.rect.h ||
                result.image.rgb.size() != static_cast<std::size_t>(tile.rect.w) * tile.rect.h * 3)
                throw std::runtime_error("图块尺寸或字节数错误");
            disk_.put(tile_path(job.id, assignment.item.tile), encode(result.image));
            trace["status"] = "done";
            tile.status = "done";
            ++job.completed;
            event("commit", job.id, assignment.item.tile, slot.pid, assignment.attempt, "图块已写入磁盘镜像");
            if (job.completed == job.tiles.size()) finalize(job);
            else checkpoint(job);
        } catch (const std::exception& e) {
            tile.status = "failed";
            trace["status"] = "failed";
            trace["error"] = e.what();
            event("tile_failed", job.id, assignment.item.tile, slot.pid, assignment.attempt, e.what());
            if (active(job)) mark_failed(job, std::string("图块无法提交: ") + e.what());
            else checkpoint(job);
        }
    }

    void reap(Slot& slot) {
        if (slot.pid <= 0) return;
        int status = 0;
        const auto pid = waitpid(slot.pid, &status, WNOHANG);
        if (pid <= 0) return;
        const auto reason = slot.fault.empty()
            ? (WIFSIGNALED(status) ? "进程退出，信号 " + std::to_string(WTERMSIG(status))
                                   : "进程退出，状态 " + std::to_string(WEXITSTATUS(status)))
            : slot.fault;
        if (slot.work) {
            const auto assignment = *slot.work;
            auto& job = jobs_.at(assignment.item.job);
            auto& tile = job.tiles.at(assignment.item.tile);
            auto& trace = tile.attempts.back();
            trace["end"] = timestamp();
            trace["status"] = "failed";
            trace["error"] = reason;
            event("worker_exit", job.id, assignment.item.tile, pid, assignment.attempt, reason);
            tile.pid = 0;
            if (active(job)) {
                tile.status = "queued";
                enqueue(job.id, assignment.item.tile);
                event("requeue", job.id, assignment.item.tile, pid, assignment.attempt, "图块按原优先级重新入队");
            } else {
                tile.status = "failed";
            }
            checkpoint(job);
        } else {
            event("worker_exit", 0, 0, pid, 0, reason);
        }
        if (slot.fd >= 0) close(slot.fd);
        slot = Slot{};
    }

    void run() {
        std::vector<pollfd> fds(slots_.size());
        for (;;) {
            {
                std::lock_guard lock(mutex_);
                if (closing_) return;
                for (std::size_t i = 0; i < slots_.size(); ++i) fds[i] = {slots_[i].fd, POLLIN, 0};
            }
            poll(fds.data(), fds.size(), 15);
            for (std::size_t i = 0; i < slots_.size(); ++i) {
                if (!(fds[i].revents & (POLLIN | POLLHUP | POLLERR))) continue;
                Result result{};
                const bool received = recv_result(fds[i].fd, result);
                std::lock_guard lock(mutex_);
                auto& slot = slots_[i];
                if (received) {
                    complete(slot, std::move(result));
                } else {
                    close(slot.fd);
                    slot.fd = -1;
                    kill(slot.pid, SIGKILL);
                }
            }
            std::lock_guard lock(mutex_);
            if (closing_) return;
            for (auto& slot : slots_) {
                // A final result can arrive between poll() and waitpid(). Drain that
                // frame first so the decision follows actual commit state.
                if (slot.fd >= 0 && slot.work) {
                    pollfd fd{slot.fd, POLLIN, 0};
                    if (poll(&fd, 1, 0) > 0 && (fd.revents & POLLIN)) continue;
                }
                reap(slot);
                if (slot.pid == 0) {
                    try { spawn(slot); }
                    catch (const std::exception& e) { std::cerr << "Worker replacement: " << e.what() << '\n'; }
                }
            }
            dispatch();
        }
    }

    const std::string state_epoch_ = new_token();
    Config options_;
    JobSelector selector_;
    Disk disk_;
    const std::uintmax_t image_bytes_ = std::filesystem::file_size(options_.disk);
    std::vector<Slot> slots_;
    std::mutex mutex_;
    std::mutex seams_mutex_;
    std::thread thread_;
    bool closing_ = false;
    std::map<Id, Job> jobs_;
    std::deque<Item> high_, normal_;
    std::deque<Json> events_;
    std::deque<WorkerStop> stops_;
    std::map<std::string, Session> sessions_;
    Id last_delete_ = 0;
    Id next_device_ = 1;
    Id next_job_ = 1, next_event_ = 1, next_attempt_ = 1, next_order_ = 1;
};

void reply(httplib::Response& response, const Json& value, int code = 200) {
    response.status = code;
    response.set_header("Cache-Control", "no-store");
    response.set_content(serialize(value), "application/json; charset=utf-8");
}

void login_response(Scheduler& scheduler, const httplib::Request& request, httplib::Response& response,
                    const Account& account, const std::string& token, std::int64_t cookie_seconds,
                    bool revoke_legacy = false) {
    Json result{{"user", {{"username", account.username}, {"role", account.role}}}};
    if (tab_mode(request)) {
        result["session"] = {{"token", token}, {"expires_at", scheduler.session_expiry(token)}};
        // Only the old bearer explicitly carried by this tab is superseded.
        // An unrelated cookie session (or another tab's bearer) stays valid.
        scheduler.logout(request, true);
    } else {
        if (revoke_legacy) scheduler.logout(request);
        response.set_header("Set-Cookie", "tileflow_session=" + token +
            "; Path=/; HttpOnly; SameSite=Strict; Max-Age=" + std::to_string(cookie_seconds));
    }
    reply(response, result);
}

template<class Fn>
auto endpoint(Fn handle) {
    return [handle = std::move(handle)](const httplib::Request& request, httplib::Response& response) {
        try {
            tab_mode(request);
            handle(request, response);
        }
        catch (const HttpError& e) { reply(response, {{"error", e.what()}}, e.code); }
        catch (const Json::exception&) { reply(response, {{"error", "请求格式无效"}}, 400); }
        catch (const std::out_of_range&) { reply(response, {{"error", "编号超出范围"}}, 400); }
        catch (const std::exception& e) {
            std::cerr << request.path << ": " << e.what() << '\n';
            reply(response, {{"error", "服务端无法完成请求"}}, 500);
        }
    };
}

void image_response(httplib::Response& response, const Bytes& data, const char* type) {
    response.set_header("Cache-Control", "private, no-store");
    response.set_content(reinterpret_cast<const char*>(data.data()), data.size(), type);
}

bool wants_preview(const httplib::Request& request) {
    return request.has_param("preview") && request.get_param_value("preview") == "1";
}

}

// Parse the same manifest as scheduler recovery, without instantiating a
// scheduler, repairing metadata, or dispatching unfinished jobs.
std::string snapshot_json(int fd) {
    auto disk = Disk::snapshot(fd);
    const auto st = disk->stats();
    Json jobs = Json::array();
    if (disk->exists("/jobs")) {
        for (const auto& folder : disk->list("/jobs")) {
            if (folder.empty() || folder.find_first_not_of("0123456789") != std::string::npos) continue;
            const auto id = std::stoull(folder);
            const auto path = base(id);
            if (!disk->exists(path + "/meta.json")) continue;
            const auto meta = Json::parse(disk->read(path + "/meta.json"));
            const auto total = meta.at("tiles").size();
            std::size_t done = 0;
            for (std::size_t i = 0; i < total; ++i)
                if (disk->exists(tile_path(id, i))) ++done;
            const bool failed = meta.at("status") == "failed" ||
                (meta.value("uses_run_marker", false) && !disk->exists(path + "/active"));
            jobs.push_back({{"id", id}, {"name", meta.at("name")}, {"owner", meta.at("owner")},
                            {"submitted", meta.at("submitted")}, {"op", meta.at("op")},
                            {"status", disk->exists(path + "/final.png") ? "done" : failed ? "failed" : "queued"},
                            {"done", done}, {"total", total}});
        }
    }
    std::sort(jobs.begin(), jobs.end(), [](const Json& a, const Json& b) {
        return a.at("submitted") > b.at("submitted");
    });
    // Bound decoding costs on the 2 GiB host. Text details cover every job.
    for (std::size_t i = 0; i < jobs.size() && i < 4; ++i) {
        auto& job = jobs[i];
        try {
            const auto source = disk->read(base(job.at("id").get<Id>()) + "/source");
            job["thumbnail"] = base64(preview_jpeg(source, 112));
        } catch (const std::exception&) { /* A missing preview must not hide a job. */ }
    }
    return serialize({{"jobs", std::move(jobs)}, {"total_blocks", st.total_blocks},
                      {"free_blocks", st.free_blocks}});
}

int serve(const Config& options) {
    Scheduler scheduler(options);
    // Public classroom accounts are an explicit deployment choice, never a
    // request parameter. Other values retain normal password authentication.
    const char* demo_login_setting = std::getenv("TILEFLOW_DEMO_LOGIN");
    const bool demo_login = demo_login_setting && std::string(demo_login_setting) == "1";
    DeadlockLab deadlock;
    ProducerConsumerLab buffer_lab;
    httplib::Server http;
    http.set_payload_max_length(max_upload + 65536);
    http.set_read_timeout(15);
    http.set_write_timeout(15);
    http.set_keep_alive_timeout(3);
    if (!http.set_mount_point("/", options.web.string()))
        throw std::runtime_error("Cannot load web assets: " + options.web.string());
    http.Get("/api/health", [](const auto&, auto& response) { reply(response, {{"status", "ok"}}); });
    http.Get("/api/deadlock", endpoint([&](const auto& request, auto& response) {
        if (scheduler.identify(request).role != "admin") throw HttpError(403, "需要管理员权限");
        reply(response, deadlock.snapshot());
    }));
    http.Post("/api/deadlock", endpoint([&](const auto& request, auto& response) {
        if (scheduler.identify(request).role != "admin") throw HttpError(403, "需要管理员权限");
        const Json body = Json::parse(request.body);
        if (!body.is_object() || body.size() != 1 || !body.contains("scenario") ||
            (body["scenario"] != "pair" && body["scenario"] != "triple" && body["scenario"] != "banker"))
            throw HttpError(400, "请选择有效的死锁实验场景");
        Json initial;
        if (!deadlock.start(body.at("scenario"), initial))
            throw HttpError(409, "已有实验正在运行，已同步当前进度");
        reply(response, initial);
    }));
    http.Get("/api/producer-consumer", endpoint([&](const auto& request, auto& response) {
        if (scheduler.identify(request).role != "admin") throw HttpError(403, "需要管理员权限");
        reply(response, buffer_lab.snapshot());
    }));
    http.Post("/api/producer-consumer", endpoint([&](const auto& request, auto& response) {
        if (scheduler.identify(request).role != "admin") throw HttpError(403, "需要管理员权限");
        const Json body = Json::parse(request.body);
        if (!body.is_object() || body.size() != 1 || !body.contains("scenario") ||
            (body["scenario"] != "full" && body["scenario"] != "empty" && body["scenario"] != "multi"))
            throw HttpError(400, "请选择有效的生产者与消费者实验场景");
        Json initial;
        if (!buffer_lab.start(body.at("scenario"), initial))
            throw HttpError(409, "已有实验正在运行，已同步当前进度");
        reply(response, initial);
    }));
    http.Get("/api/login-options", endpoint([&](const auto& request, auto& response) {
        Json quick = demo_login ? Json::array({"alice", "bob", "admin"}) : Json::array();
        if (!demo_login && !tab_mode(request)) {
            const auto token = cookie_token(request, "tileflow_quick_session");
            if (!token.empty()) {
                try { quick = resolve_shortcut_session(token).at("accounts"); }
                catch (const ControlClientError&) { /* Password login remains available. */ }
            }
        }
        reply(response, {{"accounts", Json::array({
            {{"username", "alice"}, {"role", "user"}, {"label", "用户 Alice"}},
            {{"username", "bob"}, {"role", "user"}, {"label", "用户 Bob"}},
            {{"username", "admin"}, {"role", "admin"}, {"label", "管理员"}},
        })}, {"quick_accounts", std::move(quick)}, {"demo_mode", demo_login}});
    }));
    http.Post("/api/login", endpoint([&](const auto& request, auto& response) {
        const bool tab = tab_mode(request);
        const Json body = Json::parse(request.body);
        if (demo_login) {
            if (!body.is_object() || !body.contains("username") || !body["username"].is_string())
                throw HttpError(400, "请选择课程演示账号");
            for (const auto& item : body.items())
                if (item.key() != "username" && item.key() != "password")
                    throw HttpError(400, "课程演示登录只接受账号名称");
            if (body.contains("password") && !body["password"].is_string())
                throw HttpError(400, "登录字段格式无效");
            const auto [account, token] = scheduler.quick_login(body["username"].get<std::string>(),
                timestamp() + 8 * 60 * 60 * 1000);
            login_response(scheduler, request, response, account, token, 28800, true);
            return;
        }
        if (tab) {
            if (!body.is_object() || body.size() != 2 || !body.contains("username") ||
                !body["username"].is_string() || !body.contains("password") || !body["password"].is_string())
                throw HttpError(400, "登录只接受用户名和密码");
        }
        const auto [account, token] = scheduler.login(body.at("username"), body.at("password"));
        if (tab) {
            login_response(scheduler, request, response, account, token, 28800);
            return;
        }
        // Only a newly verified password may issue/refresh shortcut grants.
        // Shortcut lookups and quick-login never pass through this path.
        try {
            const Json shortcut = issue_shortcut_session(account.username, scheduler.session_expiry(token),
                cookie_token(request, "tileflow_quick_session"));
            const auto seconds = std::clamp<std::int64_t>(
                (shortcut.at("expires_at").get<std::int64_t>() - timestamp()) / 1000, 0, 3600);
            if (seconds > 0) response.set_header("Set-Cookie", "tileflow_quick_session=" +
                shortcut.at("token").get<std::string>() + "; Path=/; HttpOnly; SameSite=Strict; Max-Age=" +
                std::to_string(seconds));
        } catch (const std::exception&) {
            // An optional helper outage must not turn a valid password login
            // into a failure, or leak a helper response/credential to logs.
        }
        login_response(scheduler, request, response, account, token, 28800);
    }));
    http.Post("/api/quick-login", endpoint([&](const auto& request, auto& response) {
        const Json body = Json::parse(request.body);
        if (!body.is_object() || body.size() != 1 || !body.contains("username") || !body["username"].is_string())
            throw HttpError(400, "快捷登录只接受账号名称");
        const auto name = body["username"].get<std::string>();
        if (name != "alice" && name != "bob" && name != "admin") throw HttpError(400, "未知账号");
        if (demo_login) {
            const auto [account, token] = scheduler.quick_login(name, timestamp() + 8 * 60 * 60 * 1000);
            login_response(scheduler, request, response, account, token, 28800, true);
            return;
        }
        if (tab_mode(request)) throw HttpError(401, "请在当前标签页使用密码登录");
        try {
            const Json scope = resolve_shortcut_session(cookie_token(request, "tileflow_quick_session"), name);
            const auto expires_at = scope.at("expires_at").get<std::int64_t>();
            const auto seconds = std::min<std::int64_t>(3600, (expires_at - timestamp()) / 1000);
            if (seconds <= 0) throw ShortcutUnauthorized("快捷登录授权已过期，请使用密码登录");
            const auto [account, token] = scheduler.quick_login(name, expires_at);
            login_response(scheduler, request, response, account, token, seconds, true);
        } catch (const ShortcutUnauthorized& error) {
            throw HttpError(401, error.what());
        } catch (const ControlClientError& error) {
            throw HttpError(503, error.what());
        }
    }));
    http.Post("/api/session/fork", endpoint([&](const auto& request, auto& response) {
        // Authenticate before examining any optional body; a cookie cannot
        // authorize this route, and caller-supplied identity/expiry is unused.
        if (!tab_mode(request)) throw HttpError(401, "请使用当前标签页的登录凭据");
        scheduler.identify(request);
        if (!request.body.empty()) {
            const Json body = Json::parse(request.body);
            if (!body.is_object() || !body.empty()) throw HttpError(400, "会话复制不接受额外参数");
        }
        const auto [account, token] = scheduler.fork_session(request);
        reply(response, {{"user", {{"username", account.username}, {"role", account.role}}},
                         {"session", {{"token", token}, {"expires_at", scheduler.session_expiry(token)}}}});
    }));
    http.Post("/api/session/leave", endpoint([&](const auto& request, auto& response) {
        reply(response, scheduler.presence(request, true));
    }));
    http.Post("/api/logout", endpoint([&](const auto& request, auto& response) {
        scheduler.logout(request);
        if (!tab_mode(request))
            response.set_header("Set-Cookie", "tileflow_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0");
        reply(response, {{"status", "ok"}});
    }));
    http.Post("/api/quick-login/forget", endpoint([&](const auto& request, auto& response) {
        if (tab_mode(request)) {
            scheduler.logout(request);
            reply(response, {{"status", "ok"}});
            return;
        }
        bool unavailable = false;
        const auto token = cookie_token(request, "tileflow_quick_session");
        if (!token.empty()) {
            try { revoke_shortcut_session(token); }
            catch (const ShortcutUnauthorized&) { /* Already absent/expired. */ }
            catch (const ControlClientError&) { unavailable = true; }
        }
        scheduler.logout(request);
        response.set_header("Set-Cookie", "tileflow_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0");
        response.set_header("Set-Cookie", "tileflow_quick_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0");
        if (unavailable) {
            reply(response, {{"error", "本机已退出，快捷授权撤销服务暂不可用"}, {"local_cleared", true}}, 503);
            return;
        }
        reply(response, {{"status", "ok"}});
    }));
    http.Post("/api/recovery-watch", endpoint([&](const auto& request, auto& response) {
        scheduler.identify(request);
        try {
            reply(response, create_recovery_watch());
        } catch (const ControlClientError& error) {
            throw HttpError(503, error.what());
        }
    }));
    http.Post("/api/control-session", endpoint([&](const auto& request, auto& response) {
        const auto user = scheduler.identify(request);
        if (user.role != "admin") throw HttpError(403, "需要管理员权限");
        try {
            reply(response, create_control_session(user.username, scheduler.control_summary(user)));
        } catch (const ControlClientError& error) {
            throw HttpError(503, error.what());
        }
    }));
    http.Get("/api/state", endpoint([&](const auto& request, auto& response) {
        const auto user = scheduler.identify(request);
        const Id since = request.has_param("since") ? std::stoull(request.get_param_value("since")) : 0;
        const bool delta = request.has_param("delta") && request.get_param_value("delta") == "1";
        const auto epoch = request.has_param("epoch") ? request.get_param_value("epoch") : std::string{};
        auto result = scheduler.state(user, since, delta, epoch, request.get_param_value("cache") == "1");
        if (user.role == "admin" && request.get_param_value("resources") == "1")
            result["resources"] = resource_sample(options.disk, result.at("workers"));
        if (demo_login && request.has_header("X-TileFlow-Browser"))
            result["online"] = scheduler.presence(request);
        reply(response, result);
    }));
    http.Post("/api/jobs/delete", endpoint([&](const auto& request, auto& response) {
        const auto user = scheduler.identify(request);
        if (request.get_header_value("Content-Type").find("application/json") != 0)
            throw HttpError(415, "请使用 JSON 提交删除请求");
        reply(response, scheduler.delete_jobs(user, Json::parse(request.body)));
    }));
    http.Post("/api/jobs", endpoint([&](const auto& request, auto& response) {
        const auto user = scheduler.identify(request);
        if (!request.form.has_file("image")) throw HttpError(400, "请上传图像");
        const auto& img = request.form.get_file("image");
        const auto id = scheduler.submit(user, img.filename, request.form.get_field("op"),
            request.form.get_field("priority"), bytes(img.content));
        reply(response, {{"id", id}}, 201);
    }));
    http.Get(R"(/api/jobs/(\d+)/verify)", endpoint([&](const auto& request, auto& response) {
        const auto user = scheduler.identify(request);
        reply(response, scheduler.verify(user, std::stoull(request.matches[1].str())));
    }));
    http.Get(R"(/api/jobs/(\d+)/seams)", endpoint([&](const auto& request, auto& response) {
        const auto user = scheduler.identify(request);
        reply(response, scheduler.seams(user, std::stoull(request.matches[1].str())));
    }));
    http.Get(R"(/api/jobs/(\d+)/(source|result))", endpoint([&](const auto& request, auto& response) {
        const auto user = scheduler.identify(request);
        const Id id = std::stoull(request.matches[1].str());
        const std::string kind = request.matches[2];
        // Limit simultaneous full-frame decodes on the small classroom server.
        // Image conversion happens outside the scheduler's lock.
        if (wants_preview(request)) {
            static std::mutex preview_mutex;
            std::lock_guard lock(preview_mutex);
            const auto data = scheduler.file(user, id, kind, 0, true);
            return image_response(response, preview_jpeg(data), "image/jpeg");
        }
        const auto data = scheduler.file(user, id, kind);
        if (kind == "result") response.set_header("Content-Disposition",
            "attachment; filename=\"tileflow-" + std::to_string(id) + ".png\"");
        image_response(response, data, data.front() == 0xff ? "image/jpeg" : "image/png");
    }));
    http.Get(R"(/api/jobs/(\d+)/tiles/(\d+))", endpoint([&](const auto& request, auto& response) {
        const auto user = scheduler.identify(request);
        const Id id = std::stoull(request.matches[1].str());
        const auto index = std::stoull(request.matches[2].str());
        const auto data = scheduler.file(user, id, "tile", index, wants_preview(request));
        if (wants_preview(request)) return image_response(response, preview_jpeg(data), "image/jpeg");
        image_response(response, data, "image/png");
    }));
    http.Get("/api/storage/inspect", endpoint([&](const auto& request, auto& response) {
        const auto account = scheduler.identify(request);
        const auto path = request.has_param("path") ? request.get_param_value("path") : "/jobs";
        const auto page = request.has_param("offset") ? request.get_param_value("offset") : "0";
        if (page.empty() || page.size() > 9 || page.find_first_not_of("0123456789") != std::string::npos)
            throw HttpError(400, "目录偏移无效");
        reply(response, scheduler.inspect(account, path, std::stoul(page), request.get_param_value("bitmap") == "1",
                                          request.get_param_value("pointers") == "all"));
    }));
    http.Post(R"(/api/storage/reread/(\d+)/(\d+))", endpoint([&](const auto& request, auto& response) {
        const auto user = scheduler.identify(request);
        reply(response, scheduler.reread(user, std::stoull(request.matches[1].str()),
                                        std::stoull(request.matches[2].str())));
    }));
    http.Post("/api/experiments/paging", endpoint([&](const auto& request, auto& response) {
        if (scheduler.identify(request).role != "admin") throw HttpError(403, "需要管理员权限");
        if (request.body.size() > 16384) throw HttpError(413, "页面置换实验请求过大");
        try {
            reply(response, paging_experiment(Json::parse(request.body)));
        } catch (const std::invalid_argument& e) {
            throw HttpError(400, e.what());
        }
    }));
    http.Post("/api/experiments/cache", endpoint([&](const auto& request, auto& response) {
        if (scheduler.identify(request).role != "admin") throw HttpError(403, "需要管理员权限");
        static std::mutex experiment_mutex;
        std::unique_lock lock(experiment_mutex, std::try_to_lock);
        if (!lock.owns_lock()) throw HttpError(409, "缓存实验正在运行");
        if (request.body.empty()) {
            reply(response, Json::parse(cache_benchmark_json()));
            return;
        }
        const Json body = Json::parse(request.body);
        if (!body.is_object()) throw HttpError(400, "缓存实验参数必须是对象");
        for (const auto& item : body.items())
            if (item.key() != "scenario" && item.key() != "capacities") throw HttpError(400, "缓存实验包含未知参数");
        std::string scenario = "locality";
        if (body.contains("scenario")) {
            if (!body["scenario"].is_string()) throw HttpError(400, "缓存场景无效");
            scenario = body["scenario"].get<std::string>();
        }
        if (scenario != "classic" && scenario != "locality" && scenario != "scan" && scenario != "thrash" &&
            scenario != "lesson" && scenario != "album" && scenario != "switching" && scenario != "focus")
            throw HttpError(400, "缓存场景无效");
        std::vector<unsigned> capacities;
        if (body.contains("capacities")) {
            const Json& values = body["capacities"];
            if (!values.is_array() || values.empty() || values.size() > 8) throw HttpError(400, "缓存容量数量必须为1到8");
            for (const Json& value : values) {
                if (!value.is_number_integer() || value < 0 || value > 32) throw HttpError(400, "缓存容量必须为0到32的整数");
                const unsigned capacity = value.get<unsigned>();
                if (std::find(capacities.begin(), capacities.end(), capacity) != capacities.end())
                    throw HttpError(400, "缓存容量不能重复");
                capacities.push_back(capacity);
            }
        }
        try { reply(response, Json::parse(cache_benchmark_json(scenario, capacities))); }
        catch (const std::invalid_argument& error) { throw HttpError(400, error.what()); }
    }));
    http.Post("/api/scheduler/policy", endpoint([&](const auto& request, auto& response) {
        const auto user = scheduler.identify(request);
        if (user.role != "admin") throw HttpError(403, "需要管理员权限");
        const Json body = Json::parse(request.body);
        if (!body.is_object() || body.size() != 1 || !body.contains("policy") || !body["policy"].is_string())
            throw HttpError(400, "只接受一个固定调度策略名称");
        reply(response, scheduler.set_policy(user, body["policy"].get<std::string>()));
    }));
    http.Post(R"(/api/workers/(\d+)/stop)", endpoint([&](const auto& request, auto& response) {
        const auto user = scheduler.identify(request);
        scheduler.terminate(user, std::stoi(request.matches[1].str()));
        reply(response, {{"status", "stopping"}}, 202);
    }));
    if (!http.bind_to_port("127.0.0.1", options.port))
        throw std::runtime_error("Cannot bind the selected local port");
    std::signal(SIGTERM, stop_signal);
    std::signal(SIGINT, stop_signal);
    scheduler.start();
    std::cout << "TileFlow OS listening on http://127.0.0.1:" << options.port
              << " (" << options.workers << " workers, " << options.policy << ")\n"
              << std::flush;
    std::atomic<bool> stopped{false};
    std::thread listener([&] { http.listen_after_bind(); stopped = true; });
    while (!stopping && !stopped) std::this_thread::sleep_for(40ms);
    http.stop();
    listener.join();
    scheduler.shutdown();
    return 0;
}

}
