# SPDX-License-Identifier: MPL-2.0


def stack(children):
    return {"type": "stack", "children": children}


def row(children):
    return {"type": "row", "children": children}


def text(value):
    return {"type": "text", "value": value}


def metric(label, value):
    return {"type": "metric", "label": label, "value": value}


def progress(label, percent):
    return {"type": "progress", "label": label, "percent": percent}


def table(columns, rows):
    return {"type": "table", "columns": columns, "rows": rows}


def actions(items):
    return {"type": "actions", "items": items}


def badge(label, tone):
    return {"type": "badge", "label": label, "tone": tone}
