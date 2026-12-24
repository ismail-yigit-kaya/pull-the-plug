// Bridge between the MiniDB engine and the page. Every call takes and returns text (JSON).
#include <algorithm>
#include <cstdio>
#include <random>

#include "../engine/bytes.h"
#include "../engine/database.h"
#include "../engine/encoding.h"
#include "../engine/error.h"

namespace {
std::string quote(std::string_view s) {
    std::string out = "\"";
    for (char c : s) {
        if (c == '"' || c == '\\') (out += '\\') += c;
        else if (static_cast<unsigned char>(c) < 0x20) {
            char buffer[8];
            std::snprintf(buffer, sizeof buffer, "\\u%04x", c);
            out += buffer;
        } else out += c;
    }
    return out + "\"";
}
template <typename List, typename Print>
std::string array(const List& list, Print print) {
    std::string out = "[";
    for (const auto& item : list) (out += out.size() > 1 ? "," : "") += print(item);
    return out + "]";
}
// Values travel as strings: JavaScript numbers cannot hold every 64-bit integer.
std::string valueJson(const Value& v) { return isNull(v) ? "null" : quote(toDisplay(v)); }
std::string rowJson(const Row& row) { return array(row, valueJson); }

// A simulated disk: two files and the ordered log of what was done to them.
// Operations have global numbers so the page can refer to any point in time.
struct Operation {
    int file;  // 0 = data, 1 = WAL
    enum Kind { Write, Truncate, Sync } kind;
    uint64_t offset;
    std::vector<uint8_t> bytes;
    int statement;
};
struct Disk {
    std::vector<uint8_t> base[2];  // content before the first logged operation
    std::vector<Operation> log;
    size_t firstNumber = 0;
    int statement = 0;
    bool dead = false;
    size_t next() const { return firstNumber + log.size(); }
};

class DiskFile : public MemoryFile {
public:
    DiskFile(std::shared_ptr<Disk> disk, int file) : disk_(std::move(disk)), file_(file) {
        const auto& base = disk_->base[file_];
        if (!base.empty()) MemoryFile::write(0, base.data(), base.size());
    }
    void write(uint64_t offset, const void* data, size_t length) override {
        const auto* p = static_cast<const uint8_t*>(data);
        record(Operation::Write, offset, {p, p + length});
        MemoryFile::write(offset, data, length);
    }
    void truncate(uint64_t length) override {
        record(Operation::Truncate, length, {});
        MemoryFile::truncate(length);
    }
    void sync() override { record(Operation::Sync, 0, {}); }

private:
    std::shared_ptr<Disk> disk_;
    int file_;
    void record(Operation::Kind kind, uint64_t offset, std::vector<uint8_t> bytes) {
        if (disk_->dead) throw DbError("the power is off");
        disk_->log.push_back({file_, kind, offset, std::move(bytes), disk_->statement});
    }
};

void apply(std::vector<uint8_t>& file, const Operation& op, size_t from, size_t to) {
    if (op.kind == Operation::Truncate) file.resize(static_cast<size_t>(op.offset));
    if (op.kind != Operation::Write || from >= to) return;
    file.resize(std::max(file.size(), static_cast<size_t>(op.offset) + to));
    std::copy(op.bytes.begin() + from, op.bytes.begin() + to, file.begin() + op.offset + from);
}

struct Saved {
    size_t operation;  // number of disk operations when the statement was acknowledged
    int statement;
    uint64_t content;
};

const PagerOptions kOptions{4096, 16 * 1024};
constexpr size_t kLogLimit = 1500;

std::shared_ptr<Disk> disk;
std::unique_ptr<Database> db;
std::vector<Saved> history;
std::vector<PageId> reads;

uint64_t contentHash() {
    uint64_t h = 14695981039346656037ull;
    const auto add = [&](PageId root) {
        for (auto c = BTree(db->pager(), root).first(); c.valid(); c.next())
            for (std::string_view part : {c.key(), c.value()}) {
                for (char byte : part) h = (h ^ static_cast<unsigned char>(byte)) * 1099511628211ull;
                h = (h ^ part.size()) * 1099511628211ull;
            }
    };
    add(db->pager().catalogRoot());
    for (const auto& [name, table] : db->tables()) add(table.root);
    return h;
}

void open() {
    db = std::make_unique<Database>(std::make_unique<DiskFile>(disk, 0), std::make_unique<DiskFile>(disk, 1), kOptions);
    history = {{disk->next(), disk->statement, contentHash()}};
}

void remember() {
    const uint64_t content = contentHash();
    if (history.back().content != content) history.push_back({disk->next(), disk->statement, content});
}

// Folds old operations into the base image once they are certainly on disk.
void shortenLog() {
    if (disk->log.size() < kLogLimit) return;
    size_t keep = disk->log.size() - kLogLimit / 3;
    for (int file : {0, 1}) {
        size_t durable = 0;
        for (size_t i = 0; i < keep; i++)
            if (disk->log[i].file == file && disk->log[i].kind == Operation::Sync) durable = i + 1;
        for (size_t i = durable; i < keep; i++)
            if (disk->log[i].file == file) {
                keep = i;
                break;
            }
    }
    for (size_t i = 0; i < keep; i++) {
        const Operation& op = disk->log[i];
        apply(disk->base[op.file], op, 0, op.bytes.size());
    }
    disk->log.erase(disk->log.begin(), disk->log.begin() + keep);
    disk->firstNumber += keep;
    while (history.size() > 1 && history[1].operation <= disk->firstNumber) history.erase(history.begin());
}

std::string execute(std::string_view sql) {
    shortenLog();
    disk->statement++;
    reads.clear();
    db->pager().onRead = [](PageId id) {
        if (id != 0 && reads.size() < 5000 && (reads.empty() || reads.back() != id)) reads.push_back(id);
    };
    std::string out = "{\"statement\":" + std::to_string(disk->statement);
    try {
        const Result r = db->execute(sql);
        out += ",\"columns\":" + array(r.columns, quote);
        out += ",\"count\":" + std::to_string(r.rows.size());
        const std::vector<Row> shown(r.rows.begin(), r.rows.begin() + std::min<size_t>(r.rows.size(), 200));
        out += ",\"rows\":" + array(shown, rowJson);
        if (r.affected) out += ",\"affected\":" + std::to_string(*r.affected);
    } catch (const std::exception& e) {
        out += ",\"error\":" + quote(e.what());
    }
    db->pager().onRead = nullptr;
    if (!db->inTransaction() && !db->pager().failed()) remember();
    return out + ",\"reads\":" + array(reads, [](PageId id) { return std::to_string(id); }) + "}";
}

std::string pageJson(PageId id, bool table) {
    const auto page = db->pager().read(id);
    const uint8_t* p = page->bytes;
    const bool leaf = p[0] == 1;
    const size_t count = getU16(p + 2);
    size_t used = 8;
    std::string keys, rows, children = leaf ? "" : std::to_string(getU32(p + 4));
    for (size_t i = 0; i < count; i++) {
        const uint8_t* e = p + getU16(p + 8 + 2 * i);
        const size_t keyLength = getU16(e), valueLength = getU16(e + 2);
        used += 6 + keyLength + valueLength;
        const std::string_view key(reinterpret_cast<const char*>(e + 4), keyLength);
        const std::string_view value(key.data() + keyLength, valueLength);
        const std::string comma = i ? "," : "";
        std::string shown = std::to_string(decodeRowId(key));
        if (!table) {
            // Index key: encoded value followed by the row number.
            const char tag = key[0];
            if (tag == 1) shown = std::to_string(decodeRowId(key.substr(0, 9)));
            else if (tag == 0) shown = "NULL";
            else {
                shown.clear();
                for (size_t j = 1; j + 10 < key.size(); j++) {
                    shown += key[j];
                    if (key[j] == 0) j++;
                }
            }
        }
        keys += comma + quote(shown);
        if (!leaf) children += "," + std::to_string(getU32(reinterpret_cast<const uint8_t*>(value.data())));
        else rows += comma + (table ? rowJson(decodeRow(value)) : "[" + quote(std::to_string(decodeRowId(key))) + "]");
    }
    return "{\"id\":" + std::to_string(id) + ",\"leaf\":" + (leaf ? "true" : "false") +
           ",\"state\":" + std::to_string(static_cast<int>(db->pager().pageState(id))) +
           ",\"used\":" + std::to_string(used) + ",\"next\":" + std::to_string(leaf ? getU32(p + 4) : 0) +
           ",\"keys\":[" + keys + "],\"rows\":[" + rows + "],\"children\":[" + children + "]}";
}

std::string treeJson(const std::string& name, const std::string& of, PageId root, const std::vector<std::string>& columns) {
    std::vector<PageId> pages;
    BTree(db->pager(), root).check([&](PageId id) { pages.push_back(id); });
    return "{\"name\":" + quote(name) + ",\"of\":" + quote(of) + ",\"root\":" + std::to_string(root) +
           ",\"columns\":" + array(columns, quote) +
           ",\"pages\":" + array(pages, [&](PageId id) { return pageJson(id, of.empty()); }) + "}";
}

std::string walJson(File& file) {
    return array(Wal::inspect(file), [](const Wal::Record& r) {
        return "{\"commit\":" + std::string(r.commit ? "true" : "false") + ",\"page\":" + std::to_string(r.page) +
               ",\"valid\":" + (r.valid ? "true" : "false") + ",\"applied\":" + (r.applied ? "true" : "false") + "}";
    });
}

// Rebuilds one file as it is after the first `count` logged operations, everything included.
std::vector<uint8_t> fileAt(int file, size_t count) {
    auto bytes = disk->base[file];
    for (size_t i = 0; i < count; i++)
        if (disk->log[i].file == file) apply(bytes, disk->log[i], 0, disk->log[i].bytes.size());
    return bytes;
}

std::string state() {
    std::string trees;
    for (const auto& [name, t] : db->tables()) {
        std::vector<std::string> columns;
        for (const ColumnDef& c : t.columns) columns.push_back(c.name);
        trees += (trees.empty() ? "" : ",") + treeJson(name, "", t.root, columns);
        for (const Index& index : t.indexes) trees += "," + treeJson(index.name, t.name, index.root, {"row"});
    }
    MemoryFile wal;
    const auto bytes = fileAt(1, disk->log.size());
    if (!bytes.empty()) wal.write(0, bytes.data(), bytes.size());
    return "{\"pageSize\":" + std::to_string(kPageSize) + ",\"pages\":" + std::to_string(db->pager().pageCount()) +
           ",\"free\":" + std::to_string(db->pager().freePages().size()) +
           ",\"transaction\":" + (db->inTransaction() ? "true" : "false") + ",\"trees\":[" + trees + "]" +
           ",\"wal\":" + walJson(wal) + ",\"firstOperation\":" + std::to_string(disk->firstNumber) +
           ",\"operations\":" + array(disk->log, [](const Operation& op) {
               const char* kinds[] = {"write", "truncate", "sync"};
               return "{\"file\":\"" + std::string(op.file ? "wal" : "data") + "\",\"kind\":\"" + kinds[op.kind] +
                      "\",\"offset\":" + std::to_string(op.offset) + ",\"length\":" + std::to_string(op.bytes.size()) +
                      ",\"statement\":" + std::to_string(op.statement) + "}";
           }) +
           ",\"saved\":" + array(history, [](const Saved& s) {
               return "{\"operation\":" + std::to_string(s.operation) + ",\"statement\":" + std::to_string(s.statement) + "}";
           }) + "}";
}

// Cuts the power after `cut` operations. Synced operations survive. For the others:
// mode 0 loses them all, 1 keeps them all, 2 keeps a random part, down to single 512-byte sectors.
std::string crash(size_t cut, int mode, unsigned seed) {
    cut = std::clamp(cut, disk->firstNumber, disk->next()) - disk->firstNumber;
    std::mt19937 random(seed);
    size_t durable[2] = {0, 0};
    for (size_t i = 0; i < cut; i++)
        if (disk->log[i].kind == Operation::Sync) durable[disk->log[i].file] = i + 1;
    auto after = std::make_shared<Disk>();
    size_t lost = 0, torn = 0;
    for (int file : {0, 1}) after->base[file] = disk->base[file];
    for (size_t i = 0; i < cut; i++) {
        const Operation& op = disk->log[i];
        auto& bytes = after->base[op.file];
        const bool safe = i < durable[op.file] || mode == 1 || op.kind == Operation::Sync;
        if (safe) {
            apply(bytes, op, 0, op.bytes.size());
        } else if (mode == 0 || random() % 3 == 0) {
            lost++;
        } else if (op.kind == Operation::Truncate) {
            apply(bytes, op, 0, 0);
        } else {
            size_t kept = 0, sectors = 0;
            for (size_t at = 0; at < op.bytes.size(); at += 512, sectors++)
                if (random() % 3) apply(bytes, op, at, std::min(at + 512, op.bytes.size())), kept++;
            if (kept < sectors) torn++;
        }
    }

    const auto states = history;
    size_t expected = 0;
    while (expected + 1 < states.size() && states[expected + 1].operation <= disk->firstNumber + cut) expected++;
    after->firstNumber = disk->firstNumber + cut;
    after->statement = disk->statement;
    MemoryFile wal;
    if (!after->base[1].empty()) wal.write(0, after->base[1].data(), after->base[1].size());
    const std::string records = walJson(wal);

    disk->dead = true;  // the old engine must not write anything while it is destroyed
    disk = after;
    std::string error;
    try {
        open();  // the real recovery code runs here
        db->verify();
    } catch (const std::exception& e) {
        error = e.what();
    }
    int recovered = -1;
    for (size_t i = expected; error.empty() && i < states.size() && i <= expected + 1; i++)
        if (states[i].content == history.back().content) {
            recovered = history.back().statement = states[i].statement;
            break;
        }
    return "{\"wal\":" + records + ",\"lost\":" + std::to_string(lost) + ",\"torn\":" + std::to_string(torn) +
           ",\"expected\":" + std::to_string(states[expected].statement) + ",\"recovered\":" + std::to_string(recovered) +
           ",\"error\":" + quote(error) + "}";
}

void reset() {
    if (disk) disk->dead = true;
    disk = std::make_shared<Disk>();
    open();
}
}  // namespace

extern "C" const char* minidb_call(const char* command, const char* argument) {
    static std::string answer;
    const std::string_view name = command;
    try {
        if (!db || name == "reset") reset();
        if (name == "exec") answer = execute(argument);
        else if (name == "state") answer = state();
        else if (name == "checkpoint") {
            shortenLog();
            db->pager().checkpoint();
            answer = "{}";
        } else if (name == "crash") {
            unsigned long cut = 0;
            int mode = 0;
            unsigned seed = 0;
            std::sscanf(argument, "%lu %d %u", &cut, &mode, &seed);
            answer = crash(cut, mode, seed);
        } else answer = "{}";
    } catch (const std::exception& e) {
        answer = "{\"error\":" + quote(e.what()) + "}";
    }
    return answer.c_str();
}
