#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
SimpleComfy 图库迁移脚本（手动运行，复制不删）。

把旧版平铺的 blobs/images/ + blobs/meta/ 里的图与 md，
按 gallery.json 里的 user / char 复制到按「user×char」命名的分组目录（子文件夹）。

- 只复制，不删除旧文件（旧 images/、meta/ 原样保留，作保底）。
- 分组目录名 = groupKey(user, char)，与插件 JS 的 promptHash 完全一致。
- md 若缺 user / char 字段，会在 frontmatter 末尾补两行。

用法（在本文件所在目录运行）：
    python migrate_legacy.py                 # 用默认路径，真复制
    python migrate_legacy.py --dry-run       # 只预览，不写
    python migrate_legacy.py --root "D:/xxx/simplecomfy"   # 指定 simplecomfy 根目录
"""

import argparse
import json
import os
import shutil
import sys

# Windows 控制台默认 GBK，强制 UTF-8 输出避免中文预览乱码
try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass

# 默认 simplecomfy 根目录（= _tauritavern/extension-store/simplecomfy）
DEFAULT_ROOT = r"D:/soft/TauriTavern/_tauritavern/extension-store/simplecomfy"

# 旧版固定目录名
LEGACY_IMAGES = "images"
LEGACY_META = "meta"


def to_int32(x: int) -> int:
    """复现 JS 的 ToInt32（32 位有符号截断）。"""
    x &= 0xFFFFFFFF
    if x >= 0x80000000:
        x -= 0x100000000
    return x


def prompt_hash(p: str) -> str:
    """与 store.ts 的 promptHash 完全一致（djb2 变体，16 进制）。"""
    h1 = 5381
    h2 = 52711
    for ch in p:
        c = ord(ch)
        h1 = to_int32(h1 * 33) ^ c
        h2 = to_int32(h2 * 31) ^ c
    a = h1 & 0xFFFFFFFF
    b = h2 & 0xFFFFFFFF
    return f"{a:08x}{b:08x}{len(p):x}"


def group_key(user: str, char: str) -> str:
    """与 store.ts 的 groupKey 一致：hash(user + '\\u0000' + char)。"""
    return prompt_hash(user + "\u0000" + char)


def yaml_quote(s: str) -> str:
    return "'" + s.replace("'", "''") + "'"


def inject_user_char(md: str, user: str, char: str) -> str:
    """给缺 user/char 的 md 的 frontmatter 补两行（插到结尾 --- 之前）。"""
    lines = md.split("\n")
    if not lines or lines[0].strip() != "---":
        return md
    # 找第二个 ---
    end = -1
    for i in range(1, len(lines)):
        if lines[i].strip() == "---":
            end = i
            break
    if end < 0:
        return md
    fm_body = lines[1:end]
    has_user = any(line.startswith("user:") for line in fm_body)
    has_char = any(line.startswith("char:") for line in fm_body)
    extra = []
    if user and not has_user:
        extra.append("user: " + yaml_quote(user))
    if char and not has_char:
        extra.append("char: " + yaml_quote(char))
    if not extra:
        return md
    new_lines = lines[:end] + extra + lines[end:]
    return "\n".join(new_lines)


def load_owner_map(gallery_path: str) -> dict:
    """读 gallery.json，返回 stamp(int) → {user, char}。"""
    if not os.path.isfile(gallery_path):
        print(f"[!] 找不到 gallery.json：{gallery_path}")
        return {}
    with open(gallery_path, "r", encoding="utf-8") as f:
        data = json.load(f)
    owner = {}
    for group in data.values():
        if not isinstance(group, dict):
            continue
        user = group.get("user", "") or ""
        char = group.get("char", "") or ""
        for stamp in group.get("versions", []) or []:
            if isinstance(stamp, int):
                owner[stamp] = {"user": user, "char": char}
    return owner


def main():
    ap = argparse.ArgumentParser(description="SimpleComfy 旧图迁移（复制不删）")
    ap.add_argument("--root", default=DEFAULT_ROOT, help="simplecomfy 根目录")
    ap.add_argument("--dry-run", action="store_true", help="只预览，不实际复制")
    args = ap.parse_args()

    root = args.root
    blobs = os.path.join(root, "blobs")
    gallery_path = os.path.join(root, "kv", "index", "gallery.json")
    images_dir = os.path.join(blobs, LEGACY_IMAGES)
    meta_dir = os.path.join(blobs, LEGACY_META)

    if not os.path.isdir(blobs):
        print(f"[!] blobs 目录不存在：{blobs}")
        return 1
    if not os.path.isdir(images_dir):
        print(f"[!] 旧 images 目录不存在：{images_dir}（可能已经迁移过）")
        return 0

    owner = load_owner_map(gallery_path)
    if not owner:
        print("[!] gallery.json 里没有可用的分组（user/char）数据，无法判断归属，退出。")
        return 1

    # 收集旧图文件
    files = sorted(os.listdir(images_dir))
    img_files = [f for f in files if os.path.isfile(os.path.join(images_dir, f))]

    copied_img = 0
    copied_md = 0
    skipped = 0
    groups = set()

    for fname in img_files:
        base, ext = os.path.splitext(fname)
        if not base.isdigit():
            continue
        stamp = int(base)
        ext = ext.lower().lstrip(".")
        if ext not in ("png", "webp"):
            continue
        o = owner.get(stamp)
        if not o:
            skipped += 1
            print(f"  - 跳过（无归属）：{fname}")
            continue
        table = group_key(o["user"], o["char"])
        groups.add(table)
        dst_dir = os.path.join(blobs, table)
        dst_img = os.path.join(dst_dir, fname)
        src_img = os.path.join(images_dir, fname)

        tag = "[预览]" if args.dry_run else "[复制]"
        print(f"  {tag} {fname} -> {table}/  (user={o['user']!r}, char={o['char']!r})")

        if not args.dry_run:
            os.makedirs(dst_dir, exist_ok=True)
            if not os.path.exists(dst_img):
                shutil.copy2(src_img, dst_img)
            copied_img += 1
        else:
            copied_img += 1

        # md
        src_md = os.path.join(meta_dir, f"{stamp}.md")
        if os.path.isfile(src_md):
            dst_md = os.path.join(dst_dir, f"{stamp}.md")
            if not args.dry_run:
                with open(src_md, "r", encoding="utf-8") as mf:
                    md = mf.read()
                md2 = inject_user_char(md, o["user"], o["char"])
                with open(dst_md, "w", encoding="utf-8") as mf:
                    mf.write(md2)
            copied_md += 1

    print()
    print("==== 完成 ====")
    print(f"分组目录数：{len(groups)}")
    print(f"图片：{copied_img} 张   md：{copied_md} 个   跳过（无归属）：{skipped} 张")
    if args.dry_run:
        print("（这是 --dry-run 预览，没有真正写入）")
    else:
        print(f"已复制到各分组目录（旧 images/、meta/ 原样保留）：{blobs}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
