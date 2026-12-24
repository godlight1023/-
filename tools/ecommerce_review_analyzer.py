"""Analyze exported ecommerce product/review CSV files.

This tool is intentionally offline and rule based. It does not access ecommerce
platforms, bypass login, or attempt to defeat anti-bot controls.
"""

from __future__ import annotations

import argparse
import csv
import re
import sys
from collections import Counter, defaultdict
from dataclasses import dataclass
from pathlib import Path


TOPICS = {
    "quality": ["破损", "坏了", "断", "脱胶", "变形", "漏水", "拉链", "缝线", "开裂", "松动"],
    "size": ["太小", "偏小", "太大", "偏大", "装不下", "不合适", "尺寸", "不匹配", "孔太小"],
    "experience": ["卡顿", "不顺滑", "难清理", "难安装", "气味", "味道", "粘不住", "刺手", "不好用"],
    "logistics": ["发货慢", "物流慢", "漏发", "错发", "包装破", "压坏", "少件"],
    "aftersales": ["退款", "退货", "换货", "客服", "补发", "售后", "不处理", "拒绝"],
    "opportunity": ["希望", "建议", "如果有", "替换装", "大号", "小号", "组合", "多一个", "增加"],
}

POSITIVE = ["好用", "满意", "不错", "方便", "结实", "顺滑", "推荐", "好评", "满意"]
NEGATIVE = ["差", "失望", "不好", "不值", "鸡肋", "垃圾", "后悔", "不推荐", "问题"]


@dataclass
class ProductSummary:
    product_id: str
    title: str
    category: str
    price: float
    supplier_price: float
    supplier_shipping: float
    monthly_sales: float
    review_count: int
    rating: float
    review_total: int = 0
    negative_reviews: int = 0
    topics: Counter[str] | None = None

    def __post_init__(self) -> None:
        if self.topics is None:
            self.topics = Counter()


def parse_float(value: str | None, default: float = 0.0) -> float:
    if value is None or not value.strip():
        return default
    value = value.replace(",", "").replace("¥", "").replace("￥", "")
    match = re.search(r"-?\d+(?:\.\d+)?", value)
    return float(match.group(0)) if match else default


def parse_int(value: str | None, default: int = 0) -> int:
    return int(round(parse_float(value, default)))


def read_products(path: Path) -> dict[str, ProductSummary]:
    result: dict[str, ProductSummary] = {}
    with path.open("r", encoding="utf-8-sig", newline="") as handle:
        for row in csv.DictReader(handle):
            product_id = (row.get("product_id") or row.get("id") or "").strip()
            if not product_id:
                continue
            result[product_id] = ProductSummary(
                product_id=product_id,
                title=(row.get("title") or "").strip(),
                category=(row.get("category") or "").strip(),
                price=parse_float(row.get("price")),
                supplier_price=parse_float(row.get("supplier_price")),
                supplier_shipping=parse_float(row.get("supplier_shipping")),
                monthly_sales=parse_float(row.get("monthly_sales")),
                review_count=parse_int(row.get("review_count")),
                rating=parse_float(row.get("rating")),
            )
    return result


def review_signal(text: str) -> tuple[set[str], bool]:
    normalized = re.sub(r"\s+", "", text or "").lower()
    topics = {topic for topic, words in TOPICS.items() if any(word in normalized for word in words)}
    negative = any(word in normalized for word in NEGATIVE) or bool(topics & {"quality", "size", "experience", "logistics", "aftersales"})
    return topics, negative


def read_reviews(path: Path, products: dict[str, ProductSummary]) -> None:
    with path.open("r", encoding="utf-8-sig", newline="") as handle:
        for row in csv.DictReader(handle):
            product_id = (row.get("product_id") or row.get("id") or "").strip()
            text = row.get("review_text") or row.get("text") or ""
            product = products.get(product_id)
            if product is None:
                continue
            topics, negative = review_signal(text)
            product.review_total += 1
            product.negative_reviews += int(negative)
            product.topics.update(topics)


def score_product(product: ProductSummary) -> tuple[float, dict[str, float]]:
    landed_cost = product.supplier_price + product.supplier_shipping
    gross_margin = max(0.0, product.price - landed_cost)
    margin_rate = gross_margin / product.price if product.price else 0.0
    negative_rate = product.negative_reviews / product.review_total if product.review_total else 0.0
    demand = min(5.0, 1.0 + (product.monthly_sales > 100) + (product.monthly_sales > 500) + (product.monthly_sales > 2000) + (product.review_count > 1000))
    margin = min(5.0, margin_rate * 10)
    review_opportunity = min(5.0, 1.0 + min(3.0, len(product.topics) * 0.6) + (0.5 if negative_rate >= 0.08 else 0.0))
    fulfillment = 5.0
    if landed_cost > 0 and product.price < landed_cost * 2.2:
        fulfillment -= 1.0
    if product.category and any(word in product.category for word in ["服装", "鞋", "电子", "食品", "保健", "美妆"]):
        fulfillment -= 1.0
    risk = max(0.0, 5.0 - min(5.0, negative_rate * 20))
    score = demand * 0.22 + margin * 0.24 + review_opportunity * 0.22 + fulfillment * 0.18 + risk * 0.14
    return round(score, 3), {
        "demand": round(demand, 3),
        "margin": round(margin, 3),
        "review_opportunity": round(review_opportunity, 3),
        "fulfillment": round(fulfillment, 3),
        "risk": round(risk, 3),
        "margin_rate": round(margin_rate, 4),
        "negative_rate": round(negative_rate, 4),
    }


def write_report(path: Path, products: dict[str, ProductSummary]) -> None:
    rows = []
    for product in products.values():
        score, factors = score_product(product)
        rows.append((score, product, factors))
    rows.sort(key=lambda item: item[0], reverse=True)

    with path.open("w", encoding="utf-8", newline="") as handle:
        writer = csv.writer(handle)
        writer.writerow([
            "rank", "product_id", "title", "category", "score", "demand", "margin",
            "review_opportunity", "fulfillment", "risk", "margin_rate", "negative_rate",
            "review_total", "negative_reviews", "topics",
        ])
        for rank, (score, product, factors) in enumerate(rows, start=1):
            writer.writerow([
                rank, product.product_id, product.title, product.category, score,
                factors["demand"], factors["margin"], factors["review_opportunity"],
                factors["fulfillment"], factors["risk"], factors["margin_rate"],
                factors["negative_rate"], product.review_total, product.negative_reviews,
                ";".join(sorted(product.topics)),
            ])


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Rank ecommerce products from exported CSV data.")
    parser.add_argument("--products", type=Path, required=True, help="Product CSV")
    parser.add_argument("--reviews", type=Path, required=True, help="Review CSV")
    parser.add_argument("--out", type=Path, default=Path("ecommerce_selection_report.csv"), help="Output CSV")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    products = read_products(args.products)
    if not products:
        print("No products found. Check product_id and CSV encoding.", file=sys.stderr)
        return 2
    read_reviews(args.reviews, products)
    write_report(args.out, products)
    print(f"Wrote {len(products)} product rows to {args.out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
