---
name: heliostat
description: Read-only planning, hardware doctor, CU ledger calculation, and authorized lifecycle contract for Heliostat (single-card heterogeneous DeepSeek-V4.1-Flash-1214 deployment).
---

# Heliostat Agent Skill（与 `heliostat` CLI 同版契约 v0.1.0.dev0）

> **铁律**：本 Skill 只调用公开 CLI `python3 -m heliostat`（安装后等价于 `heliostat`），严禁另写下载器、严禁自动租卡、严禁绕过 Colab FAQ 搞多号轮池、严禁输出或记录账号凭据与原始私有提示。

## 1. 统一命令与退出码契约

| 命令 | 属性 | 作用 |
|---|---|---|
| `python3 -m heliostat doctor` | 只读 | 检查本地规范资产、磁盘余量并可选调用 `tools/probe_single.py` 输出脱敏 JSON |
| `python3 -m heliostat plan --variant <gsq-iq1_s\|ud-iq1_s\|openuncensored> [--vram-gib X --ram-gib Y]` | 只读 | 计算权重磁盘占用、主干最低溢出与 Engram DRAM 空间，给出可行性判定 |
| `python3 -m heliostat ledger [--rate R --hard-limit L --committed C --reserved S --worst-case-new W]` | 只读 | 严格隔离外部样本与实测运行，计算毛/净有效小时与事前预算拦截 |
| `python3 -m heliostat contract` | 只读 | 输出机器可读的生命周期阶段、退出码与脱敏策略契约 |
| `python3 -m heliostat plugin check [dir]` | 只读 | 调用 `sdk/plugin-kit/check.py` 静态校验单个插件或 `plugins/` 全部插件清单与 Schema |
| `python3 -m heliostat plugin list` | 只读 | 列出已发现插件的 ID、扩展点、版本与声明能力（不导入执行插件代码） |
| `python3 -m heliostat plugin inspect <dir>` | 离线 | 在 `create_test_host()` 离线测试宿主加载受信任插件并校验声明式视图 |
| `python3 -m host.web_server --host 127.0.0.1 --port 8787` | 本地面板 | 启动单账号一键部署 Web 面板与热插拔插件宿主（默认回环零付费） |
| `fetch` / `verify` / `warm` / `bench` / `stop` | **受控** | 任何产生网络大流量、磁盘写入、付费算力或远端状态变更的步骤默认返回退出码 `3`，须获主人明确逐项授权后方可执行 |

### 统一退出码
- `0`：成功 / 预检与门禁通过
- `1`：预检失败、硬件容量不足、事前预算超限拦截或评测门禁未通过
- `2`：参数非法或本地输入文件缺失
- `3`：受控操作被拦截，需要人工明确授权（绝不静默重试或自动租卡）

## 2. 使用步骤（Agent 执行规范）

1. **先读后算**：任何部署或压测前，必先运行 `doctor` 与 `plan`，确认本地盘与目标机 RAM/VRAM 满足下限，再运行 `ledger` 核对 `committed + reserved + worst_case_new <= hard_limit`。
2. **证据标签严防混写**：输出报告时严禁把 `external_colab_sku_references_not_measured`、`理论估算/算术换算` 或 `SYNTHETIC_CI_NOT_GPU_MEASURED` 写成实机实测成绩。
3. **离线质量回归校验**：对冻结题集 `bench/defense-writing-v1.jsonl` 的配对输出使用 `python3 bench/score_defense_writing.py --reference <ref.jsonl> --candidate <cand.jsonl> --same-base-checkpoint`，缺测、异源母版或任一域负变化均阻断晋级。
4. **失败清理提示**：若任一步骤失败（退出码 `1/2/3`），立即停止后续步骤并向用户汇报确切 `reason` 与只读核查命令，绝不自动启动付费实例或删除已有缓存。
