# SPDX-License-Identifier: MPL-2.0
"""Built-in Deploy plugin: delegates to runtime/recipes.py for pinned llama.cpp & ik_llama.cpp plans."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from runtime.recipes import plan as build_recipe_plan

SKU_TO_SM = {"G4": "120", "H100": "90", "A100": "80", "L4": "89", "T4": "75"}


def apply(ctx: Any) -> None:
    def plan_deploy(params: dict[str, Any]) -> dict[str, Any]:
        sku = str(params.get("sku") or "G4")
        sm = SKU_TO_SM.get(sku, "120")
        engine = str(params.get("engine") or ctx.config["default_engine"])
        pack = params.get("pack")
        verified_isa = str(params.get("verified_isa") or "generic")
        weights_dir = Path(params.get("weights_dir") or Path.cwd()).resolve()

        recipe = build_recipe_plan(
            engine=engine,
            root=weights_dir,
            sm=sm,
            verified=verified_isa,
            pack=pack,
        )
        dspark_flag = "--spec-type draft-dspark --spec-draft-n-max 3" if ctx.config.get("enable_dspark", True) else "off"
        recipe["sku"] = sku
        recipe["dspark_option"] = dspark_flag
        recipe["paid_actions_executed"] = False
        ctx.emit("deploy.planned", {"plugin_id": "deploy-llamacpp", "sku": sku, "engine": engine})
        return recipe

    def render_view() -> dict[str, Any]:
        return {
            "type": "stack",
            "children": [
                {"type": "text", "value": "通用兜底引擎：llama.cpp（GSQ+外表）与 ik_llama.cpp（UD 内表），全 Colab GPU 兼容"},
                {
                    "type": "table",
                    "columns": ["引擎", "默认权重", "DSpark 支持", "适用 SKU"],
                    "rows": [
                        ["llama.cpp", "GSQ-RCO-IQ1_S + 103G Engram", "--spec-type draft-dspark", "G4 / H100 / A100"],
                        ["ik_llama.cpp", "UD-IQ1_S (216.98G 内表)", "另测 PR 2455 行预取", "G4 / H100 / A100"],
                    ],
                },
                {"type": "actions", "items": [{"id": "plan_deploy", "label": "生成 llama.cpp 离线配方"}]},
            ],
        }

    ctx.register_action("plan_deploy", plan_deploy)
    ctx.register_view("llamacpp-panel", render_view)
