// SPDX-License-Identifier: MPL-2.0
#ifndef SHARDSPRINT_EXT
#define SHARDSPRINT_EXT
#endif
#include "hooks.hpp"
#include <cassert>
#include <cstring>
#include <unistd.h>

struct Reader {
    const uint8_t* got = nullptr;
    bool open_ram(const uint8_t* ptr, uint64_t rows, std::string&, unsigned stride) {
        got = ptr;
        return rows == 2 && stride == 144;
    }
};
int main() {
    using namespace shardsprint;
    char file[] = "/dev/shm/ss-engram-XXXXXX";
    int fd = mkstemp(file);
    assert(fd >= 0);
    uint8_t buf[96 + 288]{};
    memcpy(buf, "GGUF", 4);
    buf[4] = 3; buf[8] = 1; buf[24] = 27;
    memcpy(buf+32, "per_layer_token_embd.weight", 27);
    buf[59] = 2; buf[64] = 1; buf[71] = 2; buf[79] = 20;
    buf[96] = 42; buf[383] = 17;
    std::string err;
    ExternalEngram t;
    assert(!t.open(file, "mmap", err));
    assert(write(fd, buf, sizeof buf) == sizeof buf);
    assert(!t.open(file, "ram", err) && err.find("conflicts") != std::string::npos);
    assert(!allow_direct(file, err));
    assert(!t.open(file, "direct", err) && err.find("tmpfs") != std::string::npos);
    for (int i : {0, 4, 8, 16, 23, 24, 32, 59, 64, 71, 78, 79, 83}) {
        buf[i] ^= 1;
        assert(pwrite(fd, buf, 96, 0) == 96);
        assert(!t.open(file, "mmap", err));
        buf[i] ^= 1;
    }
    assert(pwrite(fd, buf, 96, 0) == 96);
    assert(ftruncate(fd, 383) == 0 && !t.open(file, "mmap", err));
    assert(pwrite(fd, buf, sizeof buf, 0) == sizeof buf);
    close(fd);
    char flag[] = "--ple-file";
    char* args[] = {flag, file};
    int i = 0;
    assert(!consume(1, args, i));
    assert(consume(2, args, i));
    assert(!configure("deepseek41", true, "ram"));
    assert(configure("deepseek41", false, "direct"));
    unlink(file);
    assert(table.rows() == 2 && table.data()[0] == 42 && table.data()[287] == 17);
    struct Info { bool present; int type, row_bytes; uint64_t rows; } e{true, 20, 144, 1};
    Reader reader;
    assert(!dispatch(reader, e, false, err));
    e.rows = 2; e.type = 14; e.row_bytes = 210;
    assert(bind_table(e, err) && e.type == 20 && e.row_bytes == 144);
    assert(!dispatch(reader, e, true, err));
    assert(dispatch(reader, e, false, err) && reader.got == table.data());
    // Sparse synthetic table: touch only the header and last byte.
    char large[] = "/dev/shm/ss-large-XXXXXX";
    fd = mkstemp(large);
    assert(fd >= 0);
    constexpr uint64_t rows = (103ULL << 30) / 144;
    for (int k = 0; k < 8; ++k) buf[71+k] = uint8_t(rows >> (8*k));
    assert(write(fd, buf, 96) == 96);
    assert(pwrite(fd, "Z", 1, 96 + rows*144 - 1) == 1);
    close(fd);
    assert(t.open(large, "mmap", err));
    unlink(large);
    assert(t.rows() == rows && t.data()[rows*144-1] == 'Z');
    puts("external Engram OK");
}
