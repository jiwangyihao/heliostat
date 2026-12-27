// SPDX-License-Identifier: MPL-2.0
#include <atomic>
#include <cstdint>
using Counter = std::atomic<uint32_t>;
static_assert(Counter::is_always_lock_free && sizeof(Counter) == 4);
constexpr unsigned N = 40 * 384;
static Counter cells[4 * N]{};
static Counter enabled{0};
extern "C" void expert_enable(unsigned on) { enabled.store(on, std::memory_order_relaxed); }
// Host router only. No device reads, allocation, clock, network or disk here.
extern "C" void expert_hit(unsigned layer, unsigned expert, bool decode, bool vram, float gate) {
    const unsigned mode = enabled.load(std::memory_order_relaxed);
    if (!mode || layer >= 40 || expert >= 384) return;
    unsigned i = layer * 384 + expert;
    if (mode == 2) { // Layer 1: one aggregate plane, no gate or VRAM atomics
        cells[i].fetch_add(1, std::memory_order_relaxed);
        return;
    }
    cells[i + (decode ? N : 0)].fetch_add(1, std::memory_order_relaxed);
    if (vram) cells[i + 2*N].fetch_add(1, std::memory_order_relaxed);
    if (gate >= 0 && gate <= 1)
        cells[i + 3*N].fetch_add(uint32_t(gate * 1024 + 0.5f), std::memory_order_relaxed);
}
extern "C" void expert_drain_matrix(uint32_t* dst) {
    for (unsigned i = 0; i < N; ++i)
        dst[i] = cells[i].exchange(0, std::memory_order_relaxed);
}
// Single background consumer. Per-counter deltas, not an atomic snapshot of all planes.
extern "C" void expert_drain(uint32_t* dst) {
    for (unsigned i = 0; i < 4*N; ++i)
        dst[i] = cells[i].exchange(0, std::memory_order_relaxed);
}