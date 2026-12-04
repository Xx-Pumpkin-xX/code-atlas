# Code Atlas

Extension VS Code giúp hiểu lại một codebase Python/shell mà mình không tự viết hết, hoặc đã viết cùng AI: hệ thống gồm những bộ phận nào, mỗi bộ phận có những bước nào, mỗi bước nhận gì, trả gì, xử lý gì, và **nằm ở dòng nào trong code**. Ở mọi cấp đều có thể hỏi Claude cách tối ưu hoặc thiết kế lại.

```
Tổng quan hệ thống ──bấm──▶ Bộ phận ──bấm──▶ Bước ──bấm──▶ Đoạn code thật (có số dòng, mở trong editor)
        │                      │                 │
        └──────────── 💬 Hỏi Claude: tối ưu / thiết kế lại ở đúng phạm vi đó ───────────┘
```

## Vì sao cần cách này

Tài liệu do AI viết thường **nghe hợp lý nhưng không khớp code**: nhắc tới hàm không tồn tại, số dòng sai, hoặc mô tả điều code "nên" làm. Code Atlas tách hai việc:

| Lớp | Ai làm | Tạo ra | Có thể sai không |
| --- | --- | --- | --- |
| 1. Sự thật | Bộ phân tích tĩnh (`python/atlas.py`, chạy trên máy, không cần mạng) | `.code-atlas/atlas.json`: file, hàm/class và số dòng, import, ai gọi ai, script nào chạy script nào với tham số gì, chỗ đọc/ghi file, tham số dòng lệnh | Không bịa: chỉ trích từ cây cú pháp (AST) và script shell |
| 2. Ý nghĩa | Claude | `.code-atlas/narrative.json`: bộ phận → bước, đầu vào/ra, giải thích, thuật ngữ, câu hỏi còn mở | Có thể hiểu sai, nhưng **mọi trích dẫn code đều bị kiểm tra** |
| 3. Kiểm tra | `atlas.py check` | Gắn ✓ / ✗ cho từng trích dẫn; tự sửa số dòng theo hàm thật | — |

Claude chỉ được trích code theo dạng `{"file": ..., "symbol": ...}`. Số dòng do bộ phân tích điền, nên không thể trỏ vào code không tồn tại. Trích dẫn sai hiện màu đỏ trong giao diện. Khi code thay đổi, bấm **Phân tích lại** rồi **Kiểm tra** để biết diễn giải nào đã lỗi thời.

## Cài đặt

1. Tải file `code-atlas-<version>.vsix`.
2. Trong VS Code: `Ctrl+Shift+P` → **Extensions: Install from VSIX…** → chọn file. Hoặc chạy `code --install-extension code-atlas-0.1.0.vsix`.
3. Cần Python ≥ 3.9 trên máy (`py`/`python`/`python3`; đặt `codeAtlas.pythonPath` nếu ở chỗ khác). Bộ phân tích chỉ dùng thư viện chuẩn.

## Dùng

Mở thư mục dự án, bấm biểu tượng **Code Atlas** ở thanh bên trái, hoặc `Ctrl+Shift+P` → **Code Atlas: Mở bản đồ hệ thống**.

1. **Bước 1, tự động:** bộ phân tích chạy trong khoảng một giây. Tab **Sự thật từ code** có ngay danh sách script chạy được và ai chạy chúng, bảng đọc/ghi file, cây file → hàm có số dòng. Tab **Hệ thống** hiện bản đồ thô theo thư mục.
2. **Bước 2, với Claude:** bấm **✦ Nhờ Claude viết diễn giải**. Claude đọc `atlas.digest.md` (bản tóm tắt gọn của bước 1) cùng code, rồi ghi `narrative.json`. Extension kiểm tra mọi trích dẫn ngay sau đó.
3. **Đọc:** tổng quan → bấm bộ phận → bấm bước. Mỗi bước có: làm gì (theo thứ tự), đầu vào, đầu ra, danh sách đoạn code (▸ để xem tại chỗ có tô màu, **Mở ↗** để nhảy tới editor). Bên dưới mỗi đoạn code là các sự thật máy trích được: hàm này gọi tới đâu, đọc/ghi file nào, tham số dòng lệnh nào, script nào chạy nó.
4. **Hỏi Claude:** khung 💬 ở cuối mỗi cấp gửi phần diễn giải của phạm vi đó **kèm code thật có số dòng**. Claude trả lời: hiện trạng, vấn đề kèm `file:dòng`, gợi ý xếp theo giá trị/công sức, và câu hỏi nên hỏi tác giả.

### Ba cách gọi Claude (`codeAtlas.claudeProvider`)

| Cách | Cần gì | Ghi chú |
| --- | --- | --- |
| `claude-cli` | [Claude Code](https://docs.claude.com/en/docs/claude-code) đã cài và đăng nhập (lệnh `claude`) | Dùng gói Claude của bạn. Khi viết diễn giải, Claude tự đọc file trong repo; chỉ được ghi vào `.code-atlas/` |
| `anthropic-api` | API key (lệnh **Code Atlas: Lưu Anthropic API key**, lưu trong Secret Storage) | Tính phí theo token. Claude chỉ thấy digest và README, không tự đọc file |
| `manual` | Không cần gì | Prompt được chép vào clipboard để dán vào Claude (web, desktop, Cowork). Dán JSON kết quả lại bằng **Nhập diễn giải từ clipboard** |

`auto` (mặc định) chọn theo thứ tự trên.

### Dùng không qua VS Code

```bash
python python/atlas.py analyze <repo>            # -> <repo>/.code-atlas/atlas.json + atlas.digest.md
# đưa prompts/narrative.md + atlas.digest.md cho Claude, lưu kết quả vào <repo>/.code-atlas/narrative.json
python python/atlas.py check <repo>              # kiểm tra và chuẩn hoá mọi trích dẫn
```

## Bộ phân tích nhận ra gì

- **Python**: hàm, class, method (dòng bắt đầu tính cả decorator), docstring, tham số; import (cả kiểu `sys.path.insert(0, here)` rồi `from pkg import x`); lời gọi được nối tới hàm trong repo khi xác định được; `if __name__ == "__main__"`; mọi `add_argument` (cờ, mặc định, help, có phải đường dẫn không, vào hay ra).
- **Đọc/ghi file**: `open` (theo mode), pandas `read_*`/`to_*`, `np.load/save`, `torch.load/save`, `joblib`, `json`, `pickle`, `yaml`, `savefig`, `Path.read_text/write_text`, ObsPy `read`/`read_inventory`, h5py, rasterio, xarray… Mỗi chỗ có đường dẫn (biểu thức trong code), dòng, và hàm chứa nó.
- **Shell**: hàm shell, biến có mặc định `VAR="${VAR:-x}"`, mọi dòng chạy `python x.py …`, `python -m …`, `bash y.sh …` (gộp dòng `\`), chuyển hướng ra file log.
- Dùng `git ls-files` nên tôn trọng `.gitignore`; thêm loại trừ bằng `codeAtlas.exclude`.

Giới hạn: lời gọi qua biến/động (`getattr`, callback, dict of functions) không nối được; đường dẫn file là biểu thức chứ không phải giá trị lúc chạy; chưa hỗ trợ JS/TS, Java, notebook.

## Cấu trúc repo

```
python/atlas.py        bộ phân tích + kiểm tra (thư viện chuẩn)
prompts/narrative.md   prompt viết diễn giải (schema JSON nằm trong đây)
prompts/suggest.md     prompt cho nút "Hỏi Claude"
src/                   extension (TypeScript): lệnh, gọi Python, gọi Claude, webview
media/                 giao diện webview (JS thuần, không framework, không tải gì từ mạng)
test/                  unit test cho bộ phân tích (python -m unittest discover -s test)
examples/              diễn giải mẫu cho repo Earthquake-Risk-Assessment
scripts/harness.py     chụp màn hình giao diện ngoài VS Code (dùng khi phát triển)
```

## Phát triển

```bash
npm install
npm run build          # dist/extension.js
npm run typecheck
npm run test:py
npm run package        # code-atlas-<version>.vsix
```

Mở thư mục này trong VS Code và nhấn F5 để chạy extension trong cửa sổ thử.
