# DSH Custom API — Model Discovery & Capability Enhancer

<p align="center">
  <img src="./icon.svg" width="80" height="80" alt="DSH Custom API Logo" />
</p>

Plugin mở rộng cho **DeepSeek Harness (DSH)** dành cho custom gateway:

- 🔎 **Discovery**: quét `/models` của endpoint, đọc metadata API trả về, lọc model non-chat (embedding, rerank, TTS, OCR, video, sinh ảnh…), ghi provider vào DSH kèm Vision/Thinking/Tool Calling/context đã phân giải, và báo **nguồn khớp** của từng model.
- 🧩 **Runtime enrichment**: model khai tay trong Settings (chỉ có id) được bổ sung context window, output cap, vision và reasoning levels ngay lúc chạy, không ghi đè config của bạn.
- 🛠️ Tool `discover_custom_models` / `enhance_existing_providers` và slash command `/discover-models`, `/enhance-models`.

Thiết kế lớp runtime (khớp tên theo tầng, khai báo người dùng thắng, snapshot models.dev) được tham khảo và viết lại từ [pgjh/dsh-model-metadata](https://github.com/pgjh/dsh-model-metadata) (MIT). Vendor reasoning ladder tham khảo [dsh-dc-ai-api](https://github.com/dabeecao/dsh-dc-ai-api).

---

## 🚀 Cài Đặt

```bash
# Qua npm registry
dsh plugin --profile web add dsh-custom-api

# Hoặc trực tiếp từ GitHub
dsh plugin --profile web add github:6zev/dsh-custom-api
```

---

## 🌟 Metadata lấy từ đâu

Mỗi trường (context, output, vision, reasoning, tool call) được phân giải độc lập theo thứ tự:

1. **Khai báo của bạn** trong config — thắng tuyệt đối, kể cả `reasoningEfforts: false` và `input: ["text"]`. Plugin không bao giờ ghi đè các trường này; nếu không đọc được khai báo (settings service lỗi), runtime enrichment tự tắt và ghi log lý do thay vì đoán.
2. **Metadata từ chính API endpoint** (`/models`): `context_length`, `modalities`, `architecture.modality` (chỉ phía input tính cho vision), `supported_parameters`, `reasoning_options`, cờ boolean tường minh kể cả `false`…
3. **Catalog chính hãng đi kèm DSH**: route chính thức của từng hãng trong catalog pi-ai (có `thinkingLevelMap` thật) và catalog route DeepSeek chính thức (`deepseek-official`).
4. **Aggregator** `opencode` / `opencode-go` (xếp sau catalog thật vì là bản mirror; riêng họ Hy/Hunyuan không có route hãng nên aggregator là đại diện).
5. **[Models.dev](https://models.dev/) snapshot**: xếp hạng hàng của chính hãng → id trùng đúng tên → bản mirror → model non-chat xếp cuối. Trùng id giữa các provider đều được giữ lại để xếp hạng.
6. **Vendor reasoning ladder**: chỉ dùng cho thang mức suy nghĩ khi đã biết model có reasoning nhưng không nguồn nào cho level map; nguồn này luôn được báo rõ là `vendor-ladder`.

### Khớp tên model

Chỉ bỏ tiền tố channel (phần trước dấu `/` cuối), rồi khớp theo tầng: trùng đúng id → không phân biệt hoa thường → bỏ khác biệt dấu phân cách (`deepseek-v41-flash` = `deepseek-v4.1-flash`, khớp cả display name) → catalog được phép thừa hậu tố `-exp`/`-experimental`/`-preview` → bỏ `-self`/`-official` ở cuối tên bạn viết, chỉ khi mọi tầng trên đều trượt.

**Không fuzzy matching.** Hậu tố biến thể như `-free`, `:free`, `-latest` là deployment khác nhau: không bao giờ bị cắt bỏ, và tên trần cũng không khớp sang hàng catalog chỉ khác ở các hậu tố đó. Model không khớp nguồn nào sẽ được báo kèm vài model cùng họ để tham khảo, nhưng không mượn metadata của chúng.

### An toàn wire-level

- Level map mượn từ catalog: `off` được gửi thành `none`; `off: null` được giữ nguyên (nghĩa là không gửi field). Mức nào catalog ghi không hỗ trợ thì không bị ép sang mức kề.
- Khi runtime bật reasoning cho model khai tay, system prompt được giữ ở `role: "system"` (`compat.supportsDeveloperRole: false`) trừ khi bạn tự khai `compat` — tránh gateway trả 400 vì chỉ quen `system`.

### Cache models.dev

Snapshot gọn lưu tại `$DSH_HOME/models-dev-snapshot.json` (đổi bằng `DSH_CUSTOM_API_SNAPSHOT`), dùng chung mọi profile, cập nhật plugin không làm mất. Refresh lúc khởi động (sàn 15 phút), kiểm tra mỗi giờ với ngưỡng cũ 24 giờ, revalidate bằng ETag (304 thì không tải lại), ghi atomic, lỗi mạng có sàn retry 5 phút. File snapshot do plugin khác ghi cùng shape, hoặc cache raw `api.json` cũ, đều đọc được.

Plugin **không còn tự ghi config lúc khởi động**. Runtime enrichment bổ sung tại chỗ; muốn ghi cố định vào config thì dùng tool `enhance_existing_providers` (chỉ điền trường còn trống, báo trường đã đổi và trường bị bỏ qua vì bạn đã khai).

---

## 📖 Cách Sử Dụng

### Slash command trong chat

Discovery chạy **thủ công** khi bạn gọi lệnh/tool (chưa tự refresh nền danh sách model). Provider đã cấu hình trong DSH thì không cần nhập lại baseURL/apiKey — plugin dùng baseURL/api/headers đã cấu hình và tự resolve credential (`apiKeyEnv` qua credentials service hoặc biến môi trường, hoặc credential đã lưu cho provider đó). Key chỉ nằm trong bộ nhớ lúc fetch, không ghi log/kết quả.

```text
/discover-models                  # mọi provider đã cấu hình
/discover-models my-provider      # chỉ provider có id này
/enhance-models
```

Provider chưa có baseURL hoặc giao thức không có model listing đọc được sẽ bị bỏ qua kèm lý do; một provider lỗi không chặn các provider còn lại. Kết quả báo từng provider: số chat model, model thêm/bớt, non-chat bị loại. Chỉ danh sách `models` được cập nhật — các trường provider khác (api, baseURL, apiKeyEnv, headers, compat, defaults, modelOverrides…) giữ nguyên, trường model bạn khai tay cũng vậy. Endpoint lỗi hoặc không trả chat model nào thì không ghi đè danh sách hiện có.

Cú pháp cũ cho endpoint chưa cấu hình trong DSH vẫn dùng được:

```text
/discover-models https://api.your-relay.com/v1 sk-xxxx my-provider
```

Tool `discover_custom_models` tương ứng: bỏ trống `baseURL` + `providerId` = mọi provider đã cấu hình; chỉ `providerId` = provider đó; có `baseURL` = quét ad-hoc như cũ.

### Web UI Settings

Vào **Settings → Models → Custom model API**, nhập URL và API Key, bấm **Fetch models**. Danh sách trả về được điền sẵn context/output/vision cho những trường endpoint để trống.

### Giao việc cho AI Agent

> *"Discovery lại mọi provider đã cấu hình giúp tôi"* hoặc *"Quét endpoint https://dc-ai.dabeecao.org/v1 với API key … và lưu vào DSH giúp tôi"*

---

## 🧪 Phát triển

```bash
npm test   # node:test, không cần cài thêm dependency
```

Cấu trúc: `lib/names.js` (quy tắc tên + họ model), `lib/catalog.js` (index, khớp tên, xếp hạng nguồn), `lib/snapshot.js` (models.dev snapshot + refresh), `lib/resolve.js` (phân giải capability theo trường + runtime enrichment), `lib/discover.js` (discovery provider đã cấu hình + ad-hoc, resolve credential), `lib/index.js` (entry, adapter seam, tool/command).

---

## 🔐 Cấu Hình Trusted Publisher (npm)

Workflow GitHub Actions (`.github/workflows/publish.yml`) đã được tích hợp sẵn quyền OIDC `id-token: write` và cờ `--provenance`. **Merge vào `main` sẽ publish lên npm.**

Để liên kết Trusted Publisher trên npm:
1. Truy cập: [https://www.npmjs.com/package/dsh-custom-api/access](https://www.npmjs.com/package/dsh-custom-api/access)
2. Trong phần **Publishing Access** → **Trusted Publishers**, chọn **Add Trusted Publisher** → **GitHub Actions**.
3. Điền: Repository Owner `6zev`, Repository Name `dsh-custom-api`, Workflow filename `publish.yml`.

---

## 📄 Giấy Phép

MIT License © 2026 [6zev](https://github.com/6zev). Thiết kế runtime metadata tham khảo [pgjh/dsh-model-metadata](https://github.com/pgjh/dsh-model-metadata) (MIT).
