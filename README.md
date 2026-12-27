<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-light.svg">
    <img alt="Heliostat — Single-GPU DeepSeek-V4.1-Flash at extreme precision & speed, fully managed" src="docs/assets/hero-dark.svg" width="880">
  </picture>
</p>

<p align="center">
  <a href="README.md"><strong>English</strong></a> &nbsp;·&nbsp;
  <a href="README.zh-CN.md">简体中文</a> &nbsp;·&nbsp;
  <a href="https://github.com/jiwangyihao/heliostat-plugin-colab">Colab Auth Plugin</a> &nbsp;·&nbsp;
  <a href="https://github.com/jiwangyihao/basalt">Basalt Fork</a>
</p>

<p align="center">
  <img alt="License: MPL-2.0" src="https://img.shields.io/badge/license-MPL--2.0-08C5A8?style=flat-square">
  <img alt="Context: 1M Tokens" src="https://img.shields.io/badge/context-1%2C048%2C576-FF6A23?style=flat-square">
  <img alt="Experts: 3-Tier Zero Spill" src="https://img.shields.io/badge/MoE-3--Tier%20Zero%20Spill-0F766E?style=flat-square">
  <img alt="Engine: Basalt sm_120" src="https://img.shields.io/badge/engine-Basalt%20sm__120-1E293B?style=flat-square">
  <img alt="Plugins: Hot-Swap Override" src="https://img.shields.io/badge/plugins-slot%20override-2563EB?style=flat-square">
</p>

---

**Heliostat** turns a single ephemeral 96 GB Colab GPU (such as `G4 RTX PRO 6000`) plus Host RAM into a **fully managed, extreme-precision, extreme-throughput `DeepSeek-V4.1-Flash` inference platform** — complete with full **1M context**, **zero SSD spill**, an **OpenAI / Responses / WebSocket gateway**, real-time observability, multi-user API keys, a Linux CLI + Agent Skill, and hot-swappable compute plugins.

> **Why "Heliostat"?**
> A *heliostat* is a precision mirror array that tracks a moving sun and focuses diffuse sunlight into a single, steady, high-energy beam. **Heliostat** does the same for GPU compute: it tracks ephemeral cloud GPUs and packs heterogeneous 3-tier MoE weights into a rock-solid, always-ready inference beam.

---

## Highlights

- **Single-GPU Extreme Precision (`STQ-3Tier-ZeroSpill`)** — Packs all `15,360` MoE experts across three precision tiers (`768` hottest @ `2.75-bit`, `8,274` warm @ `2.25-bit`, `6,318` cold @ `1.75-bit`) plus `103 GiB` tmpfs `IQ4_NL` Engram into a single 96 GB GPU + Host DRAM with **`0 / 15,360` SSD spill** and zero preemptions.
- **Verified Full 1M Context (`1,048,576` tokens)** — End-to-end start/middle/end needle retrieval passes `3/3` at `201K`, `403K`, `805K`, and **`957K`** tokens (`122.30 tok/s` decode at `957K`), while a **`3 × 250K` (`750K` live KV)** two-turn workload retains **`99.98%`** KV prefix cache and answers all three streams in **`1.077s`** total wall time.
- **Extreme Throughput on Blackwell (`sm_120`)** — Powered by our [`basalt`](https://github.com/jiwangyihao/basalt) fork: up to **`425.23 tok/s`** aggregate at `C=16` (`STQ-1.75`), **`142–184 tok/s`** single-stream decode on the 1M 3-tier build, and `3.43×` TTFT speedup via live expert profiling and kernel tuning.
- **Fully Managed Console & OpenAI Gateway** — Built-in TypeScript Web Console with Chat (adjustable thinking effort `max / high / low / none`), API key issuance, multi-member invites & token accounting, live slot/TTFT/TPS telemetry, and `Chat Completions` + `Responses (HTTP / SSE / WebSocket)` endpoints supporting up to `256K` output limits.
- **Zero-Edit Hot-Swappable Plugin Architecture** — External plugins override built-in slots (`compute.colab`) via `HELIOSTAT_PLUGINS_DIR` and `plugins.config.json` with zero changes to the core repository. Fork [`heliostat-plugin-colab`](https://github.com/jiwangyihao/heliostat-plugin-colab) once and pull upstream fixes cleanly forever.
- **First-Class CLI & Agent Skill** — Ships `python3 -m heliostat` (`doctor`, `plan`, `ledger`, `plugin`, `contract`) alongside a synced `skill/SKILL.md` for autonomous AI coding agents.

---

## Measured Single-GPU Performance (`G4 RTX PRO 6000 · 96 GB VRAM`)

### Full 1M Context & Multi-Stream KV Retention (`STQ-3Tier-ZeroSpill`, `--kv-pool 4M`)

| Workload | Context / KV Load | Prefill / TTFT | Decode Throughput | Needle Retrieval | VRAM / Spill |
|---|---:|---:|---:|---:|---:|
| Short single stream | `512` tok | `326–334 ms` | **`142.22 tok/s`** | — | `0 / 15,360` spill |
| Long context · 200K | `201,542` tok | `6,238 tok/s` (`32.31s`) | **`153.98 tok/s`** | **`3 / 3`** | `95.2 GiB` / `0` spill |
| Long context · 400K | `402,795` tok | `6,360 tok/s` (`63.34s`) | **`183.85 tok/s`** | **`3 / 3`** | `95.4 GiB` / `0` spill |
| Long context · 800K | `805,163` tok | `5,644 tok/s` (`142.67s`) | **`165.75 tok/s`** | **`3 / 3`** | `95.2 GiB` / `0` spill |
| Near-1M full window | **`957,106` tok** | `3,785 tok/s` (`252.86s`) | **`122.30 tok/s`** | **`3 / 3`** | `95.0 GiB` / `0` spill |
| Concurrent `3 × 250K` Turn 1 | `750,571` live KV | `142.29s` total | — | **`9 / 9`** | `96.4 GiB` / `0` preempt |
| Concurrent `3 × 250K` Turn 2 | **`99.98%` KV hit** | **`225–649 ms`** | **`1.077s` total wall** | **`3 / 3`** | `0` evictions |

### Concurrency & Quality Snapshots

| Configuration | Benchmark / Workload | Measured Result |
|---|---|---|
| `STQ-1.75` + `103 GiB` Engram (`64K`) | `C=16` concurrent burst (`c16-p750`) | **`425.23 tok/s`** wall aggregate (`P95 ITL 70.8 ms`, `99.5%` VRAM hit) |
| `STQ-3Tier-ZeroSpill` (`64K` / `1M` Mooncake) | `C=16 × 10` real trace (`q_share` / `preemptions=0`) | `52.59 tok/s` (`64K`) · `46.20 tok/s` (`1M`, `94.41%` VRAM hit) |
| `STQ-3Tier-ZeroSpill` (`--proj-edit ON`) | `tau2-bench 2.0` Airline (50 tasks) | **`88.0%`** Pass^1 (`44/50`), **`90.0%`** DB Match (`45/50`) |
| `STQ-3Tier-ZeroSpill` (`--proj-edit ON`) | `CTI-Bench` (260 tasks) | `RCM 81.0%` · `MCQ 79.0%` · `ATE Micro-F1 74.22%` |

---

## Console Showcase

<table>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/overview-dark.png">
        <source media="(prefers-color-scheme: light)" srcset="docs/assets/overview-light.png">
        <img alt="Heliostat Overview" src="docs/assets/overview-dark.png">
      </picture>
      <p align="center"><sub><strong>Overview</strong> — Live slots, concurrency & throughput sparklines, VRAM/RAM telemetry</sub></p>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/monitor-dark.png">
        <source media="(prefers-color-scheme: light)" srcset="docs/assets/monitor-light.png">
        <img alt="Heliostat Real-Time Observability" src="docs/assets/monitor-dark.png">
      </picture>
      <p align="center"><sub><strong>Real-Time Observability</strong> — 1M context status, 1m/5m/15m gateway P95 & usage</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/chat-dark.png">
        <source media="(prefers-color-scheme: light)" srcset="docs/assets/chat-light.png">
        <img alt="Heliostat Built-In Chat" src="docs/assets/chat-dark.png">
      </picture>
      <p align="center"><sub><strong>Interactive Chat</strong> — Streaming Markdown, live TTFT/TPS, 4-tier reasoning effort</sub></p>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/members-dark.png">
        <source media="(prefers-color-scheme: light)" srcset="docs/assets/members-light.png">
        <img alt="Heliostat Members & Quota" src="docs/assets/members-dark.png">
      </picture>
      <p align="center"><sub><strong>Members & Invites</strong> — Per-user / per-key token analytics & quota governance</sub></p>
    </td>
  </tr>
</table>

---

## Architecture

```mermaid
flowchart LR
  Clients["Clients · IDE · Agents<br/>OpenAI Chat / Responses / WS"] --> Gateway["Heliostat Console & Gateway<br/>panel/server + panel/web"]
  Gateway --> Slot["Slot Loader<br/>slot: compute.colab"]
  Slot -->|"Default or External Override"| ColabPlugin["heliostat-plugin-colab<br/>core/ + strategy/ hooks"]
  Gateway --> Deploy["Engine & Telemetry Plugins<br/>deploy_basalt · autotune · eval"]
  ColabPlugin --> GPU["Single Colab GPU (G4 96 GB)<br/>+ Host DRAM + tmpfs Engram"]
  Deploy --> Basalt["Basalt Fork (sm_120)<br/>3-Tier STQ · 1M Context · 4M KV"]
  Basalt --> GPU
```

---

## Zero-Edit Plugin Override

Override the official Colab auth/compute plugin without touching a single line in `heliostat`.

**1. Create or fork a derived strategy from [`heliostat-plugin-colab`](https://github.com/jiwangyihao/heliostat-plugin-colab):**

```ts
import { createColabAuthPlugin } from "heliostat-plugin-colab";

export default createColabAuthPlugin({
  allowBegin: async (adminId) => adminId === 1,
});
```

**2. Point `HELIOSTAT_PLUGINS_DIR` at the parent directory containing `plugins.config.json`:**

```json
{
  "compute.colab": {
    "id": "colab-auth",
    "trusted": true,
    "entry": "heliostat-plugin-colab/dist/index.js"
  }
}
```

Restart the server and Heliostat loads your plugin directly into the `compute.colab` slot.

---

## Quickstart

### 1. Clone the Ecosystem Side-by-Side

```bash
mkdir heliostat-workspace && cd heliostat-workspace
git clone https://github.com/jiwangyihao/heliostat.git
git clone https://github.com/jiwangyihao/heliostat-plugin-colab.git
git clone https://github.com/jiwangyihao/basalt.git
```

### 2. Build & Verify Console + Plugin Override

```bash
(cd heliostat-plugin-colab && npm ci && npm run build && npm test)
(cd heliostat/panel/server && npm ci && npm run build && npm test)
(cd heliostat/panel/web    && npm ci && npm run build && npm test)

# Cross-repo zero-edit override integration test
node --test heliostat-plugin-colab/integration/override.test.mjs
```

### 3. CLI & Agent Skill

```bash
cd heliostat
python3 -m heliostat doctor --skip-probe
python3 -m heliostat contract
python3 -m heliostat plugin list
```

Agent skill specification lives at [`skill/SKILL.md`](skill/SKILL.md), sharing the exact same subcommands, exit codes, and structured JSON output as the CLI.

---

## Ecosystem Repositories

| Repository | Role | License |
|---|---|---|
| **[`jiwangyihao/heliostat`](https://github.com/jiwangyihao/heliostat)** | Web Console, OpenAI/Responses/WS Gateway, Plugin Host & SDK, CLI/Skill, 3-Tier Packing & Benchmarks | `MPL-2.0` |
| **[`jiwangyihao/heliostat-plugin-colab`](https://github.com/jiwangyihao/heliostat-plugin-colab)** | Standalone official Colab OAuth2 & compute plugin (`core/` + `strategy/` factory for clean forking & override) | `MPL-2.0` |
| **[`jiwangyihao/basalt`](https://github.com/jiwangyihao/basalt)** | `sm_120` Blackwell inference engine fork with external Engram, live expert telemetry, autotune, `--proj-edit`, and 1M/4M KV configs | `MIT` |

---

## Live Progress & Roadmap

- [x] `STQ-3Tier-ZeroSpill` (`768×2.75 + 8,274×2.25 + 6,318×1.75` + `103 GiB` tmpfs Engram, `0` SSD spill)
- [x] Full `1,048,576` (1M) context + `4M` KV pool (`957K 3/3` needle, `3×250K` `99.98%` KV retention in `1.077s`)
- [x] Full-stack Console, OpenAI/Responses/WS Gateway (`256K` output limit, 4-tier reasoning effort), real-time observability & member analytics
- [x] Standalone `heliostat-plugin-colab` & zero-edit external `slot="compute.colab"` override
- [ ] `Terminal-Bench 4.1`, `Terminal-Bench-Science 0.1`, and open offensive security benchmark suite with wide-trace profiling *(running now)*
- [ ] Next-wave 1M-tuned `prefill-ttft` & `proj-edit-decode` CUDA kernel optimizations *(in active ABBA iteration)*

---

## License

Original source code in **Heliostat** is licensed under the **[Mozilla Public License 2.0 (MPL-2.0)](LICENSE)**. See [NOTICE.md](NOTICE.md) for third-party attributions. Upstream model weights are obtained directly from their respective sources.
