// SPDX-License-Identifier: MPL-2.0
#pragma once
#ifdef SHARDSPRINT_EXT
#include "external_engram.hpp"
#include <cstdio>

namespace shardsprint {
// One immutable sidecar per Basalt process, retained across reader reloads.
inline ExternalEngram table;
inline std::string path;
inline void begin_parse() { if (!table.data()) path.clear(); }
inline bool consume(int argc, char** argv, int& i) {
    if (!path.empty() || i+1 >= argc || !argv[i+1][0] || argv[i+1][0] == '-') {
        std::fprintf(stderr, "--ple-file requires one unique file path\n");
        return false;
    }
    path = argv[++i];
    return true;
}
inline bool configure(const char* arch, bool given, const std::string& mode) {
    if (path.empty() || !arch) return true;
    std::string err;
    if (std::string(arch) != "deepseek41") err = "--ple-file requires deepseek41";
    else if (table.open(path, given ? mode : "mmap", err)) return true;
    std::fprintf(stderr, "%s\n", err.c_str());
    return false;
}
template<class Section>
void substitute(Section& external, const Section*& section) {
    if (!table.data()) return;
    external.path = path;
    external.offset = table.offset();
    external.bytes = table.rows() * 144;
    section = &external;
}
template<class Info>
bool bind_table(Info& e, std::string& err) {
    if (!table.data()) return true;
    if (e.rows != table.rows()) { err = "Engram row count mismatch"; return false; }
    e.type = 20; e.row_bytes = 144;
    return true;
}
template<class Info>
bool validate(const Info& e, std::string& err) {
    if (!table.data()) return true;
    if (e.present && e.type == 20 && e.row_bytes == 144 && e.rows == table.rows()) return true;
    err = "--ple-file does not match model Engram metadata";
    return false;
}
template<class Reader, class Info>
bool dispatch(Reader& reader, const Info& e, bool ram, std::string& err) {
    if (ram || !validate(e, err)) {
        if (ram) err = "--ple-file conflicts with --ple-io ram";
        return false;
    }
    return reader.open_ram(table.data(), e.rows, err, e.row_bytes);
}
}
#endif
