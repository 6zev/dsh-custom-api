# DSH Custom API — Model Discovery & Capability Enhancer

<p align="center">
  <img src="./icon.svg" width="80" height="80" alt="DSH Custom API Logo" />
</p>

Plugin mở rộng cho **DeepSeek Harness (DSH)** dành cho custom gateway:

- 🔎 **Discovery**: quét `/models` của endpoint, đọc metadata API trả về, lọc model non-chat (embedding, rerank, TTS, OCR, video, sinh ảnh…), ghi provider vào DSH kèm Vision/Thinking/Tool Calling/context đã phân giải, và báo **nguồn khớp** của từng model.
- 🧩 **Runtime enrichment**: model khai tay trong Settings (chỉ có id) được bổ sung context window, output cap, vision và reasoning levels ngay lúc chạy, không ghi đè config của bạn.
- 🛠️ Tool `discover_custom_models` / `enhance_existing_providers` và slash command `/discover-models`, `/enhance-models`, `/custom-api-status`, `/refresh-metadata`, `/model-info`.
- 🔄 **Refresh nền tuỳ chọn** kèm tab **Settings → Custom API**: bật/tắt, chu kỳ, refresh khi khởi động, trạng thái từng provider và nút refresh ngay.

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

1. **Khai báo của bạn** trong config — thắng tuyệt đối, kể cả `reasoningEfforts: false` và `input: ["text"]`. Plugin không bao giờ ghi đè các trường này (kể cả `reasoningEfforts` do chính plugin ghi ở lần discovery trước — muốn nhận thang mức mới từ catalog/models.dev thì xoá trường đó một lần rồi refresh); nếu không đọc được khai báo (settings service lỗi), runtime enrichment tự tắt và ghi log lý do thay vì đoán.
2. **Metadata từ chính API endpoint** (`/models`): `context_length`, `modalities`, `architecture.modality` (chỉ phía input tính cho vision), `supported_parameters`, `reasoning_options`, cờ boolean tường minh kể cả `false`…
3. **Catalog chính hãng đi kèm DSH**: route chính thức của từng hãng trong catalog pi-ai (có `thinkingLevelMap` thật) và catalog route DeepSeek chính thức (`deepseek-official`).
4. **Hàng chính hãng trên [Models.dev](https://models.dev/)**: hàng của chính hãng sản xuất model (ví dụ provider `deepseek` cho `deepseek-v4-flash`) thắng các route còn lại, kể cả aggregator — vì aggregator remap level theo route của họ (OpenRouter ghi `deepseek-v4-flash` là off/high/xhigh, mất `low`/`max` của hãng). Snapshot đọc cả `reasoning_options` của models.dev: `toggle` → mức `off`, `effort values` → các mức tương ứng (`none` → `off`), nên thang mức của hãng được dùng nguyên vẹn; `/model-info` báo nguồn này là `models.dev (hàng chính hãng)`.
5. **Route pi-ai còn lại và aggregator** (`openrouter`, `vercel-ai-gateway`, `opencode`, `opencode-go`… — metadata của route đó, không phải của model; riêng họ Hy/Hunyuan không có route hãng nên `opencode-go` là đại diện), rồi các hàng models.dev còn lại: id trùng đúng tên → bản mirror → model non-chat xếp cuối. Trùng id giữa các provider đều được giữ lại để xếp hạng.
6. **Vendor reasoning ladder**: chỉ dùng cho thang mức suy nghĩ khi đã biết model có reasoning nhưng không nguồn nào cho level map; nguồn này luôn được báo rõ là `vendor-ladder`.

### Khớp tên model

Chỉ bỏ tiền tố channel (phần trước dấu `/` cuối), rồi khớp theo tầng: trùng đúng id → không phân biệt hoa thường → bỏ khác biệt dấu phân cách (`deepseek-v41-flash` = `deepseek-v4.1-flash`, khớp cả display name) → catalog được phép thừa hậu tố `-exp`/`-experimental`/`-preview` → bỏ `-self`/`-official` ở cuối tên bạn viết, chỉ khi mọi tầng trên đều trượt.

**Không fuzzy matching.** Hậu tố biến thể như `-free`, `:free`, `-latest` là deployment khác nhau: không bao giờ bị cắt bỏ, và tên trần cũng không khớp sang hàng catalog chỉ khác ở các hậu tố đó. Model không khớp nguồn nào sẽ được báo kèm vài model cùng họ để tham khảo, nhưng không mượn metadata của chúng.

### An toàn wire-level

- Level map mượn từ catalog: `off` được gửi thành `none`; `off: null` được giữ nguyên (nghĩa là không gửi field). Mức nào catalog ghi không hỗ trợ thì không bị ép sang mức kề.
- `reasoningEfforts` ghi vào config luôn ở dạng DSH chấp nhận: mức không hỗ trợ bị **bỏ hẳn** khỏi dict (chỉ `off` mới được để `null`), vì DSH từ chối cả provider nếu một model có mức `null`/rỗng ngoài `off`. Entry cũ đã lỡ chứa mức `null` (bản plugin trước ghi theo shape pi-ai) tự lành ở lần refresh/discover/enhance tiếp theo, và báo cáo đếm số model đã sửa (`sanitizedCount`). Một model không hợp lệ không còn làm hỏng cả provider.
- Khi runtime bật reasoning cho model khai tay, system prompt được giữ ở `role: "system"` (`compat.supportsDeveloperRole: false`) trừ khi bạn tự khai `compat` — tránh gateway trả 400 vì chỉ quen `system`.

### Cache models.dev

Snapshot gọn lưu tại `$DSH_HOME/models-dev-snapshot.json` (đổi bằng `DSH_CUSTOM_API_SNAPSHOT`), dùng chung mọi profile, cập nhật plugin không làm mất; mỗi hàng giữ cả thang mức suy nghĩ rút gọn từ `reasoning_options`. Snapshot ghi bởi bản cũ (chưa có `schemaVersion` hiện tại) vẫn đọc được, nhưng lần refresh kế tiếp sẽ tải vô điều kiện thay vì revalidate ETag — nếu không, models.dev trả 304 cho tài liệu upstream không đổi và các hàng cũ không bao giờ nhận được trường mới như thang mức; snapshot cũ cũng được coi là đến hạn refresh ngay khi khởi động bất kể tuổi file. Ngoài trường hợp nâng schema đó: refresh lúc khởi động (sàn 15 phút), kiểm tra mỗi giờ với ngưỡng cũ 24 giờ, revalidate bằng ETag (304 thì không tải lại), ghi atomic, lỗi mạng có sàn retry 5 phút. File snapshot do plugin khác ghi cùng shape, hoặc cache raw `api.json` cũ, đều đọc được. Tự refresh models.dev mặc định **bật** và tắt được trong tab Settings → Custom API; tắt vẫn bấm **Refresh metadata models.dev** thủ công được.

Plugin **không còn tự ghi config lúc khởi động**. Runtime enrichment bổ sung tại chỗ; muốn ghi cố định vào config thì dùng tool `enhance_existing_providers` (chỉ điền trường còn trống, báo trường đã đổi và trường bị bỏ qua vì bạn đã khai).

---

## 📖 Cách Sử Dụng

### Slash command trong chat

Discovery chạy khi bạn gọi lệnh/tool, bấm refresh trong tab Settings, hoặc theo chu kỳ nếu bạn bật refresh nền. Provider đã cấu hình trong DSH thì không cần nhập lại baseURL/apiKey — plugin dùng baseURL/api/headers đã cấu hình và tự resolve credential (`apiKeyEnv` qua credentials service hoặc biến môi trường, hoặc credential đã lưu cho provider đó). Key chỉ nằm trong bộ nhớ lúc fetch, không ghi log/kết quả.

| Lệnh | Cú pháp | Tác dụng |
| --- | --- | --- |
| `/discover-models` | `[providerId]` hoặc `<baseURL> [apiKey] [providerId]` | Discovery mọi provider đã cấu hình, một provider, hoặc endpoint ad-hoc chưa cấu hình |
| `/enhance-models` | `[providerId]` | Điền metadata còn thiếu vào config (chỉ chỗ trống), báo tóm tắt từng provider |
| `/custom-api-status` | — | Trạng thái refresh nền (bật/tắt, chu kỳ, lần chạy gần nhất/tới, từng provider), snapshot models.dev, số provider đã cấu hình |
| `/refresh-metadata` | — | Refresh snapshot metadata models.dev ngay |
| `/model-info` | `<modelId> [providerId]` | Metadata đã phân giải của một model: context/output/input/reasoning kèm **nguồn từng trường** và route khớp catalog |

```text
/discover-models                  # mọi provider đã cấu hình
/discover-models my-provider      # chỉ provider có id này
/enhance-models                   # điền metadata còn thiếu, mọi provider
/enhance-models my-provider       # chỉ provider này
/custom-api-status
/refresh-metadata
/model-info claude-sonnet-4-5
/model-info channel/model-x my-provider
```

`/model-info` ưu tiên model trong cấu hình provider (trường bạn khai tay thắng và được báo nguồn `declared`); model chưa có trong cấu hình sẽ được phân giải theo tên trần từ catalog/models.dev và nói rõ điều đó. Model id chứa dấu `/` vẫn dùng được: token cuối chỉ tính là `providerId` khi trùng đúng id provider đã cấu hình. Không khớp catalog nào thì lệnh báo vài model gần giống để tham khảo.

Input của `/discover-models` **không được ghi vào session log** (`recordInput: false`) vì cú pháp cũ có thể chứa apiKey. Với cú pháp ad-hoc kèm apiKey, key được lưu qua **credentials service** của DSH và cấu hình provider chỉ giữ credential ref trong `apiKeyEnv` (dùng lại ref cũ nếu provider đã có; không có credentials service thì báo lỗi rõ và không lưu provider, không bao giờ ghi raw key vào cấu hình).

Provider chưa có baseURL hoặc giao thức không có model listing đọc được sẽ bị bỏ qua kèm lý do; một provider lỗi không chặn các provider còn lại. Kết quả báo từng provider: số chat model, model thêm/bớt, non-chat bị loại. Chỉ danh sách `models` được cập nhật — các trường provider khác (api, baseURL, apiKeyEnv, headers, compat, defaults, modelOverrides…) giữ nguyên, trường model bạn khai tay cũng vậy. Endpoint lỗi hoặc không trả chat model nào thì không ghi đè danh sách hiện có.

Cú pháp cũ cho endpoint chưa cấu hình trong DSH vẫn dùng được:

```text
/discover-models https://api.your-relay.com/v1 sk-xxxx my-provider
```

Tool `discover_custom_models` tương ứng: bỏ trống `baseURL` + `providerId` = mọi provider đã cấu hình; chỉ `providerId` = provider đó; có `baseURL` = quét ad-hoc như cũ.

### Web UI Settings

Vào **Settings → Models → Custom model API**, nhập URL và API Key, bấm **Fetch models**. Danh sách trả về được điền sẵn context/output/vision cho những trường endpoint để trống.

### Tab Settings → Custom API (refresh nền)

Plugin có tab riêng **Settings → Custom API** (giữa Models và Plugins):

- **Refresh nền**: mặc định **tắt** (opt-in, vì nó ghi danh sách model và dùng credential đã lưu). Bật trong tab là áp dụng ngay, không cần restart.
- **Chu kỳ refresh**: 15 / 30 / 60 / 180 / 360 / 1440 phút (mặc định 60). Đổi chu kỳ áp dụng ngay cho lần chạy tới.
- **Refresh ngay sau khi khởi động**: mặc định bật, chỉ có tác dụng khi refresh nền đang bật; lần chạy đầu chờ khoảng 30 giây.
- **Tự refresh metadata models.dev**: mặc định bật; tắt thì snapshot không tự cập nhật nền nữa.
- Nút **Refresh model ngay** và **Refresh metadata models.dev**, kèm trạng thái: đang chạy hay không, lần chạy gần nhất/tới, kết quả từng provider (số chat model, thêm/bớt, đã lưu/không đổi/lỗi) và snapshot models.dev (số model, thời điểm cập nhật, lỗi gần nhất).

Mỗi chu kỳ refresh nền discovery lại mọi provider đã cấu hình: cập nhật danh sách model **và metadata từ chính provider** (`/models`) theo thứ tự nguồn ở trên, đồng thời snapshot models.dev tự refresh theo công tắc riêng. Trường model bạn khai tay luôn thắng. Danh sách model không đổi thì **không ghi config** (báo `không đổi`, tránh churn revision làm phiền editor đang mở); endpoint lỗi hoặc không trả chat model nào thì giữ nguyên danh sách hiện có; một provider lỗi không chặn các provider còn lại. Refresh nền, lệnh/tool discovery và nút refresh ngay dùng chung một cổng single-flight nên không bao giờ có hai discovery ghi config cùng lúc; lần chạy dài hơn chu kỳ cũng không bị chồng lấn. Trạng thái lần chạy gần nhất được lưu gọn tại `$DSH_HOME/custom-api-refresh-status.json` (chỉ id provider, trạng thái, số đếm và lỗi đã scrub — không endpoint, không key/headers) để tab vẫn hiện lịch sử sau khi restart.

Cài đặt của tab lưu qua settings service chính thức của DSH (namespace `custom-model-discovery`: `autoRefresh`, `refreshIntervalMinutes`, `refreshOnStartup`, `modelsDevAutoRefresh`) nên sửa từ tab là host áp dụng live. Riêng hai route trạng thái/refresh của tab (`GET /custom-api/status`, `POST /custom-api/refresh`, `POST /custom-api/refresh-metadata`) là route của plugin và **không nằm sau token gate của DSH**; vì vậy các POST bắt buộc same-origin (từ chối `sec-fetch-site: cross-site` và Origin/Referer khác host), còn response không chứa credential, headers hay baseURL của provider. Nếu bạn expose DSH ra mạng ngoài, hãy đặt nó sau lớp xác thực của riêng bạn như với phần còn lại của DSH.

### Giao việc cho AI Agent

> *"Discovery lại mọi provider đã cấu hình giúp tôi"* hoặc *"Quét endpoint https://dc-ai.dabeecao.org/v1 với API key … và lưu vào DSH giúp tôi"*

---

## 🧪 Phát triển

```bash
npm ci     # cài @deepseek-ai/schemastery (schema cho Settings tab)
npm test   # node:test
```

Cấu trúc: `lib/names.js` (quy tắc tên + họ model), `lib/catalog.js` (index, khớp tên, xếp hạng nguồn), `lib/snapshot.js` (models.dev snapshot + refresh), `lib/resolve.js` (phân giải capability theo trường + runtime enrichment), `lib/discover.js` (discovery provider đã cấu hình + ad-hoc, resolve credential), `lib/refresh.js` (scheduler refresh nền + trạng thái), `lib/routes.js` (route trạng thái/refresh cho tab Settings), `lib/client.js` (tab Settings → Custom API), `lib/index.js` (entry, adapter seam, tool/command).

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
