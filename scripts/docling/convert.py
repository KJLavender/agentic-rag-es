"""
Docling 版面分析：PDF -> 每頁的區塊（標題、段落、表格、圖說）和位置，給 src/ingest/docling.ts 用。

    python scripts/docling/convert.py input.pdf output.json

輸出：
{
  "pages": {"1": {"width": 595.0, "height": 842.0}, ...},
  "items": [
    {"type": "table", "page": 1, "box": [x0, y0, x1, y1], "markdown": "| a | b |\\n|---|---|\\n...", "rows": [["a", "b"], ...], "caption": "..."},
    {"type": "heading", "page": 1, "box": [...], "text": "..."},
    ...
  ]
}
box 是 0～1 的比例、左上角為原點（跟 pdf.js 那邊的行座標一樣）。
只在本機執行：corpus-local 的真實文件不會送到任何外部服務。
"""
import json
import sys

from docling.datamodel.base_models import InputFormat
from docling.datamodel.pipeline_options import PdfPipelineOptions, TableFormerMode
from docling.document_converter import DocumentConverter, PdfFormatOption
from docling_core.types.doc import DocItemLabel, TableItem

KIND = {
    DocItemLabel.TITLE: "heading",
    DocItemLabel.SECTION_HEADER: "heading",
    DocItemLabel.CAPTION: "caption",
    DocItemLabel.LIST_ITEM: "list",
    DocItemLabel.TEXT: "text",
    DocItemLabel.PARAGRAPH: "text",
}


def main(src: str, out: str) -> None:
    opts = PdfPipelineOptions()
    opts.do_ocr = False  # 掃描頁交給看圖模型（src/ingest/vision.ts），這裡只處理有文字層的 PDF
    opts.do_table_structure = True
    opts.table_structure_options.mode = TableFormerMode.ACCURATE
    opts.table_structure_options.do_cell_matching = True
    conv = DocumentConverter(format_options={InputFormat.PDF: PdfFormatOption(pipeline_options=opts)})
    doc = conv.convert(src).document

    pages = {str(n): {"width": p.size.width, "height": p.size.height} for n, p in doc.pages.items()}
    items = []
    for item, _level in doc.iterate_items():
        if not getattr(item, "prov", None):
            continue
        prov = item.prov[0]
        page = prov.page_no
        size = doc.pages[page].size
        bb = prov.bbox.to_top_left_origin(page_height=size.height)
        box = [bb.l / size.width, bb.t / size.height, bb.r / size.width, bb.b / size.height]
        if isinstance(item, TableItem):
            df = item.export_to_dataframe(doc=doc)
            rows = [[str(c) for c in df.columns]] + [[str(v) for v in r] for r in df.values.tolist()]
            caption = item.caption_text(doc) if hasattr(item, "caption_text") else ""
            items.append({"type": "table", "page": page, "box": box, "markdown": item.export_to_markdown(doc=doc), "rows": rows, "caption": caption or ""})
        elif item.label in KIND and getattr(item, "text", "").strip():
            items.append({"type": KIND[item.label], "page": page, "box": box, "text": item.text})
    with open(out, "w", encoding="utf-8") as f:
        json.dump({"pages": pages, "items": items}, f, ensure_ascii=False)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
