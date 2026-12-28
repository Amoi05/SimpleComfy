#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
批量修正 SimpleComfy 生成的参数 md 文件 frontmatter。

背景：
  旧版本把「正面提示词」（含换行）原样塞进 frontmatter 的 🟢positive 字段，
  并且 🔴negative 也用单引号包裹多行内容，导致 Obsidian 的 YAML frontmatter
  解析失败。修正后的目标格式：
    - 🟢positive 只放「正面提示词模板」（StringFormat 的 f_string，如 {a}）
    - 🔴negative 用 YAML 折叠块（保留换行）写：🔴negative: >- 后跟缩进行
    - 正文里的提示词、图片嵌入等其它内容一律不动

用法：
  python fix_meta_md.py <文件夹路径> [--template "{a}"] [--dry-run]

不备份原文件（使用者自行备份）；--dry-run 只打印将要改动，不写盘。
"""

import argparse
import os
import sys

POS_KEY = "\U0001F7E2positive"  # 🟢positive
NEG_KEY = "\U0001F534negative"  # 🔴negative


def split_frontmatter(text):
    """
    把文本切成 (frontmatter_body, rest)。
    frontmatter_body 是首尾 --- 之间的内容（不含首行 --- 和结尾 --- 行），
    rest 是结尾 --- 之后的部分（含开头换行）。
    不是合法 frontmatter 时返回 (None, None)。
    """
    lines = text.split("\n")
    if not lines or lines[0].strip() != "---":
        return None, None
    end = None
    for i in range(1, len(lines)):
        if lines[i].strip() == "---":
            end = i
            break
    if end is None:
        return None, None
    body = lines[1:end]
    rest = "\n".join(lines[end + 1:])
    return body, rest


def collect_quoted_value(lines, start):
    """
    从 lines[start] 的字段行开始，收集一个可能跨行的单引号标量。
    返回 (value_without_quotes, end_index)；不是引号值则返回 (None, start)。

    单引号标量规则：以 ' 开始，以 ' 结束，内部 '' 代表一个单引号。
    """
    first = lines[start]
    # 字段名后的第一个 ' 是值的起始
    q0 = first.find("'")
    if q0 < 0:
        return None, start

    buf = []
    i = start
    pos = q0 + 1  # 从起始引号之后开始
    while i < len(lines):
        line = lines[i]
        chunk = line[pos:] if i == start else line
        real = []  # 累积这一段去掉转义后的真实内容
        j = 0
        closed = False
        out_chars = []
        while j < len(chunk):
            ch = chunk[j]
            if ch == "'":
                if j + 1 < len(chunk) and chunk[j + 1] == "'":
                    out_chars.append("'")  # '' 转义成一个 '
                    j += 2
                    continue
                # 单个 ' 且后面没了 → 闭合
                closed = True
                j += 1
                break
            out_chars.append(ch)
            j += 1
        buf.append("".join(out_chars))
        if closed:
            return "\n".join(buf), i
        i += 1
    # 没找到闭合，返回已收集内容 + 末尾行
    return "\n".join(buf), i - 1


def transform_frontmatter(body_lines, template):
    """
    重写 frontmatter 行列表：
      - 🟢positive 字段整体替换为单行模板值
      - 🔴negative 字段整体替换为 >- 折叠块（保留换行）
    返回新行列表。没命中任何字段时返回原列表（表示无需改动）。
    """
    out = []
    changed = False
    i = 0
    n = len(body_lines)
    while i < n:
        line = body_lines[i]
        stripped = line.lstrip()

        if stripped.startswith(POS_KEY + ":"):
            value, end = collect_quoted_value(body_lines, i)
            already = (end == i and value == template)
            if already:
                out.append(line)
            else:
                out.append(f"{POS_KEY}: '{template}'")
                changed = True
            i = end + 1
            continue

        if stripped.startswith(NEG_KEY + ":"):
            value, end = collect_quoted_value(body_lines, i)
            if value is None:
                # 非引号值：已经是块标量（| / |- / > / >-）就原样保留（幂等）
                after = stripped[len(NEG_KEY) + 1:].lstrip()
                if after.startswith(">") or after.startswith("|"):
                    out.append(line)
                    i += 1
                    continue
                # 否则当作单行值包成块标量
                value = after
            out.append(f"{NEG_KEY}: |-")
            for ln in value.split("\n"):
                out.append("  " + ln)
            i = end + 1
            changed = True
            continue

        out.append(line)
        i += 1

    return out, changed


def detect_newline(text):
    return "\r\n" if "\r\n" in text else "\n"


def fix_file(path, template, dry_run):
    with open(path, "r", encoding="utf-8", newline="") as f:
        raw = f.read()
    nl = detect_newline(raw)
    # 统一成 \n 解析
    text = raw.replace("\r\n", "\n")

    body, rest = split_frontmatter(text)
    if body is None:
        return False, "无 frontmatter，跳过"

    new_body, changed = transform_frontmatter(body, template)
    if not changed:
        return False, "已是目标格式，无需改动"

    new_text = "---\n" + "\n".join(new_body) + "\n---\n" + rest
    # 还原原始换行风格
    if nl == "\r\n":
        new_text = new_text.replace("\n", "\r\n")

    if dry_run:
        return True, "将会改动（dry-run，未写盘）"

    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write(new_text)
    return True, "已修正"


def main():
    ap = argparse.ArgumentParser(description="修正 SimpleComfy 参数 md 的 frontmatter")
    ap.add_argument("folder", help="要处理的文件夹路径（会递归处理其中所有 .md）")
    ap.add_argument("--template", default="{a}", help="🟢positive 模板值，默认 {a}")
    ap.add_argument("--dry-run", action="store_true", help="只预览，不写盘")
    args = ap.parse_args()

    folder = args.folder
    if not os.path.isdir(folder):
        sys.exit(f"不是有效文件夹：{folder}")

    total = 0
    fixed = 0
    for root, _dirs, files in os.walk(folder):
        for name in sorted(files):
            if not name.lower().endswith(".md"):
                continue
            total += 1
            path = os.path.join(root, name)
            try:
                did, msg = fix_file(path, args.template, args.dry_run)
            except Exception as e:  # noqa: BLE001
                print(f"[ERROR] {path}: {e}")
                continue
            if did:
                fixed += 1
                print(f"[FIXED] {name}: {msg}")
            else:
                print(f"[SKIP ] {name}: {msg}")

    print(f"\n共扫描 {total} 个 md，需要修正 {fixed} 个"
          + ("（dry-run，未写盘）" if args.dry_run else ""))


if __name__ == "__main__":
    main()
