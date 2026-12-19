#!/usr/bin/env bash
# Builds docs/design.pdf from docs/design.md. Needs pandoc and WeasyPrint (pip install weasyprint).
set -euo pipefail
cd "$(dirname "$0")"
pandoc design.md --from markdown --to html5 --standalone --css pdf.css \
  -V maxwidth=none --metadata pagetitle="Workspace integration layer: architecture design" -o build-design.html
python3 -c "import weasyprint; weasyprint.HTML('build-design.html', base_url='.').write_pdf('design.pdf')"
rm -f build-design.html
echo "wrote docs/design.pdf"
