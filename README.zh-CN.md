<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-light.svg">
    <img alt="Heliostat — 单卡极致精度与极致性能 DeepSeek-V4.1-Flash 全自动托管推理平台" src="docs/assets/hero-dark.svg" width="880">
  </picture>
</p>

<p align="center">
  <a href="README.md">English</a> &nbsp;·&nbsp;
  <a href="README.zh-CN.md"><strong>简体中文</strong></a> &nbsp;·&nbsp;
  <a href="https://github.com/jiwangyihao/basalt">Basalt 引擎优化仓</a>
</p>

<p align="center">
  <img alt="License: MPL-2.0" src="https://img.shields.io/badge/license-MPL--2.0-08C5A8?style=flat-square">
  <img alt="Context: 1M Tokens" src="https://img.shields.io/badge/context-1%2C048%2C576-FF6A23?style=flat-square">
  <img alt="Experts: 3-Tier Zero Spill" src="https://img.shields.io/badge/MoE-三阶零溢盘-0F766E?style=flat-square">
  <img alt="Engine: Basalt sm_120" src="https://img.shields.io/badge/engine-Basalt%20sm__120-1E293B?style=flat-square">
  <img alt="Plugins: Hot-Swap Override" src="https://img.shields.io/badge/plugins-零改主仓热覆写-2563EB?style=flat-square">
</p>

---

**Heliostat（定日镜）** 让你在一张 Colab 单卡（如 96 GB `G4 RTX PRO 6000`）+ 宿主机内存上，跑出 **极致精度、极致性能、完整 1M 上下文、零 SSD 溢盘的 `DeepSeek-V4.1-Flash`**，并提供开箱即用的 **全自动托管控制台、OpenAI / Responses / WebSocket 网关、多用户配额观测、CLI + Agent Skill 以及可热覆写的插件体系**。

> **为什么叫 Heliostat（定日镜）？**
> 定日镜阵列持续追踪移动的太阳，将分散飘忽的阳光精准汇聚为一束稳定、高能的焦束。**Heliostat** 做的正是同一件事：把弹性漂移的云端单卡算力与异构三阶 MoE 专家权重，稳定汇聚成一条随时可用的 1M 上下文推理服务光束。

---

## 核心特性

- **单卡极致精度（`STQ-3Tier-ZeroSpill` 三阶零溢盘）** — 将全部 `15,360` 个 MoE 专家按热度精细分层（Top 5% 最热 `768` 专家 `2.75-bit` + 热中段 `8,274` 专家 `2.25-bit` + 冷尾 `6,318` 专家 `1.75-bit`）搭配 `103 GiB` tmpfs `IQ4_NL` Engram，全量装入单张 96 GB 显卡与宿主机内存，**`0 / 15,360` 零 SSD 溢盘**、零抢占。
- **完整 1M 上下文实机贯通（`1,048,576` tokens）** — 单会话在 `201K`、`403K`、`805K` 与 **`957K`** 真实长度下首/中/尾检索全部 **`3 / 3` 精确命中**（`957K` 解码仍达 **`122.30 tok/s`**）；**`3 路 × 250K`（`750K` 同时在线 KV）** 两轮并发跨轮 KV 留存率 **`99.98%`**，三路并发追问总墙钟仅 **`1.077 秒`**。
- **Blackwell（`sm_120`）极致推理吞吐** — 配合专属 [`basalt`](https://github.com/jiwangyihao/basalt) 引擎分支：`C=16` 并发聚合高达 **`425.23 tok/s`**（`STQ-1.75`），1M 三阶版单流解码 **`142–184 tok/s`**，首字延迟提速 `3.43×`。
- **全自动托管控制台与多协议网关** — 内置 TypeScript 全栈控制台，支持对话体验（四档思考强度 `max / high / low / none`）、多成员邀请、独立 API 密钥签发与用量统计、实时槽位/首字/吞吐曲线，原生兼容 `Chat Completions` 与 `Responses (HTTP / SSE / WebSocket)`，单次输出上限 `256K`。
- **插件覆写** — 所有插件都可以通过各自的扩展点被 override，无需修改核心代码。
- **CLI 与 Agent Skill 同版同步** — 内置 `python3 -m heliostat` 命令行工具与配套 [`skill/SKILL.md`](skill/SKILL.md)，天然面向 AI Agent 自动化编排。

---

## 单卡实测成绩（`G4 RTX PRO 6000 · 96 GB VRAM`）

### 完整 1M 上下文与多路长文 KV 留存（`STQ-3Tier-ZeroSpill`，`--kv-pool 4M`）

| 测试场景 | 输入长度 / 在线 KV | 预填 / 首字延迟 | 解码吞吐 | 首/中/尾检索 | 显存 / 溢盘 |
|---|---:|---:|---:|---:|---:|
| 短文单流 | `512` tok | `326–334 ms` | **`142.22 tok/s`** | — | `0 / 15,360` 溢盘 |
| 200K 长文 | `201,542` tok | `6,238 tok/s`（`32.31s`） | **`153.98 tok/s`** | **`3 / 3`** | `95.2 GiB` / `0` 溢盘 |
| 400K 长文 | `402,795` tok | `6,360 tok/s`（`63.34s`） | **`183.85 tok/s`** | **`3 / 3`** | `95.4 GiB` / `0` 溢盘 |
| 800K 长文 | `805,163` tok | `5,644 tok/s`（`142.67s`） | **`165.75 tok/s`** | **`3 / 3`** | `95.2 GiB` / `0` 溢盘 |
| 近 1M 满窗 | **`957,106` tok** | `3,785 tok/s`（`252.86s`） | **`122.30 tok/s`** | **`3 / 3`** | `95.0 GiB` / `0` 溢盘 |
| `3 × 250K` 并发第 1 轮 | `750,571` 在线 KV | 总墙钟 `142.29s` | — | **`9 / 9`** | `96.4 GiB` / `0` 抢占 |
| `3 × 250K` 并发第 2 轮 | **`99.98%` KV 命中** | **`225–649 ms`** | **总墙钟 `1.077s`** | **`3 / 3`** | `0` 驱逐 |

### 并发吞吐与能力基准

| 配置档位 | 测试集 / 负载 | 实测结果 |
|---|---|---|
| `STQ-1.75` + `103 GiB` Engram（`64K`） | `C=16` 高并发压测（`c16-p750`） | 墙钟聚合 **`425.23 tok/s`**（`P95 ITL 70.8 ms`，显存命中 `99.5%`） |
| `STQ-3Tier-ZeroSpill`（`64K` / `1M` Mooncake） | `C=16 × 10` 真实轨迹（`preemptions=0`） | `52.59 tok/s`（`64K`） · `46.20 tok/s`（`1M`，显存命中 `94.41%`） |
| `STQ-3Tier-ZeroSpill`（`--proj-edit ON`） | `tau2-bench 2.0` Airline（全量 50 题） | **`88.0%`** Pass^1（`44/50`），**`90.0%`** DB Match（`45/50`） |
| `STQ-3Tier-ZeroSpill`（`--proj-edit ON`） | `CTI-Bench`（260 题） | `RCM 81.0%` · `MCQ 79.0%` · `ATE Micro-F1 74.22%` |

---

## 控制台界面一览

<table>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/overview-dark.png">
        <source media="(prefers-color-scheme: light)" srcset="docs/assets/overview-light.png">
        <img alt="Heliostat 概览" src="docs/assets/overview-dark.png">
      </picture>
      <p align="center"><sub><strong>总览仪表盘</strong> — 实时槽位、并发与吞吐曲线、显存与内存水位</sub></p>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/monitor-dark.png">
        <source media="(prefers-color-scheme: light)" srcset="docs/assets/monitor-light.png">
        <img alt="Heliostat 实时观测" src="docs/assets/monitor-dark.png">
      </picture>
      <p align="center"><sub><strong>实时观测</strong> — 1M 上下文状态、1/5/15 分钟网关首字 P95 与用量统计</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/chat-dark.png">
        <source media="(prefers-color-scheme: light)" srcset="docs/assets/chat-light.png">
        <img alt="Heliostat 内置对话" src="docs/assets/chat-dark.png">
      </picture>
      <p align="center"><sub><strong>内置对话工作区</strong> — 流式 Markdown 渲染、实时 TTFT/TPS、四档思考强度</sub></p>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/members-dark.png">
        <source media="(prefers-color-scheme: light)" srcset="docs/assets/members-light.png">
        <img alt="Heliostat 成员与配额" src="docs/assets/members-dark.png">
      </picture>
      <p align="center"><sub><strong>成员与邀请</strong> — 分成员 / 分密钥 Token 计量与团队治理</sub></p>
    </td>
  </tr>
</table>

---

## 架构总览

```mermaid
flowchart LR
  Clients["客户端 · IDE · Agent<br/>OpenAI Chat / Responses / WS"] --> Gateway["Heliostat 控制台与网关<br/>panel/server + panel/web"]
  Gateway --> Slot["Plugin slots"]
  Slot -->|Override| Provider["Provider implementation"]
  Gateway --> Deploy["部署与观测插件<br/>deploy_basalt · autotune · eval"]
  Provider --> GPU["Colab 单卡（G4 96 GB）<br/>+ Host DRAM + tmpfs Engram"]
  Deploy --> Basalt["Basalt 优化分支（sm_120）<br/>三阶 STQ · 1M 上下文 · 4M KV"]
  Basalt --> GPU
```

---

## 零改主仓插件覆写

所有插件都可以通过其宿主提供的扩展点覆写，无需修改核心代码。对于支持外部槽位的宿主，将 `HELIOSTAT_PLUGINS_DIR` 指向受信目录，在其中创建 `plugins.config.json`。

配置模板（占位符须换成当前宿主已注册的槽位与插件 ID）：

```json
{
  "<slot>": {
    "id": "<plugin-id>",
    "trusted": true,
    "entry": "my-plugin/dist/index.js"
  }
}
```

入口必须位于受信目录内。服务端在启动时加载配置；修改后重启服务端。

---

## 快速上手

### 1. 同级克隆项目

```bash
mkdir heliostat-workspace && cd heliostat-workspace
git clone https://github.com/jiwangyihao/heliostat.git
git clone https://github.com/jiwangyihao/basalt.git
```

### 2. 构建并测试控制台

```bash
(cd heliostat/panel/server && npm ci && npm run build && npm test)
(cd heliostat/panel/web    && npm ci && npm run build && npm test)
```

### 3. CLI 与 Agent Skill

```bash
cd heliostat
python3 -m heliostat doctor --skip-probe
python3 -m heliostat contract
python3 -m heliostat plugin list
```

Agent 技能规范位于 [`skill/SKILL.md`](skill/SKILL.md)，与 CLI 严格复用同一套子命令、退出码与 JSON 输出格式。

---

## 项目仓库

| 仓库 | 定位 | 协议 |
|---|---|---|
| **[`jiwangyihao/heliostat`](https://github.com/jiwangyihao/heliostat)** | 全栈控制台、OpenAI/Responses/WS 网关、动态插件宿主与 SDK、CLI/Skill、三阶权重打包与压测套件 | `MPL-2.0` |
| **[`jiwangyihao/basalt`](https://github.com/jiwangyihao/basalt)** | Blackwell `sm_120` 推理引擎优化分支，集成外置 Engram、专家热度遥测、自动调优、`--proj-edit` 与 1M/4M KV 配置 | `MIT` |

---

## 实时进度

- [x] `STQ-3Tier-ZeroSpill`（`768×2.75 + 8,274×2.25 + 6,318×1.75` + `103 GiB` tmpfs Engram，零 SSD 溢盘）
- [x] 完整 `1,048,576`（1M）上下文 + `4M` KV 池（`957K 3/3` 首中尾命中、`3×250K` `99.98%` 跨轮留存 `1.077s`）
- [x] 全栈控制台、OpenAI/Responses/WS 网关（`256K` 输出上限、四档思考强度）、实时观测与成员用量统计
- [x] 插件 SDK、外部槽位加载与覆写验证
- [ ] `Terminal-Bench 4.1`、`Terminal-Bench-Science 0.1` 与开源攻防网安基准 + 全轨迹 Profile *（实跑中）*
- [ ] 面向 1M 窗口的新一轮 `prefill-ttft` 与 `proj-edit-decode` CUDA 核级优化 *（迭代中）*

---

## 开源协议

**Heliostat** 自研源码采用 **[Mozilla Public License 2.0 (MPL-2.0)](LICENSE)**，第三方组件归属见 [NOTICE.md](NOTICE.md)。模型权重请按各上游原始协议自行获取。
