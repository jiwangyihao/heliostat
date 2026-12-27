// SPDX-License-Identifier: MPL-2.0
#pragma once
#include <cstdint>
#include <string>

namespace shardsprint {
// Single-tensor GGUF v3; 256 values = 8 IQ4_NL blocks per row.
class ExternalEngram {
    const uint8_t* mapping_ = nullptr;
    uint64_t size_ = 0, offset_ = 0, rows_ = 0;
public:
    ExternalEngram() = default;
    ExternalEngram(const ExternalEngram&) = delete;
    ExternalEngram& operator=(const ExternalEngram&) = delete;
    ~ExternalEngram();
    bool open(const std::string& path, const std::string& mode, std::string& err);
    const uint8_t* data() const { return mapping_ ? mapping_ + offset_ : nullptr; }
    uint64_t rows() const { return rows_; }
    uint64_t offset() const { return offset_; }
};
bool allow_direct(const std::string& path, std::string& err);
}
