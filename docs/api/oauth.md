# OAuth / OIDC API

MindAuth OAuth 2.0 / OIDC 域的端点参考，涵盖协议端点、授权管理端点、发现端点与健康检查。

> **维护提示**：修改 src/routes/oauth.js、src/modules/oauth/* 时需同步更新本文档及 [../third-party-integration.md](../third-party-integration.md)。

> **文档分工**：第三方接入教程见 [../third-party-integration.md](../third-party-integration.md) 和 [Public Client PKCE 指南](../public-client-pkce.md)。桌面、移动、Mod 和浏览器客户端使用无 secret 的 Public Client + Authorization Code + PKCE S256；服务端集成继续使用 Confidential Client。RFC 8628 Device Flow 路径与 React 页面见 [../DEVICE_AUTH.md](../DEVICE_AUTH.md)。开发者应用创建和目录 API 见 [developer-applications.md](developer-applications.md)。

**通用说明**：

- 路由适配层：`src/routes/oauth.js`（挂载于 `/api`）；业务逻辑：`src/modules/oauth/oauthIssuer.js`。
- 协议端点请求体为 **JSON**（`Content-Type: application/json`），不支持 form-encoded。
- 对外接入流程和服务端示例见 [第三方 OAuth 接入指南](../third-party-integration.md)。MindAuth 发布 Discovery 和 UserInfo，但不签发 ID Token、也不提供 `jwks_uri`；依赖签名 ID Token 验证的客户端不适用于当前契约。
- 当前公开契约端点：`GET /api/authorize`、`POST /api/token`、`GET /api/userinfo`、`POST /api/introspect`、`POST /api/revoke` 和 `GET /.well-known/openid-configuration`。`/api/token` 同时接收授权码和 refresh grant。旧 `POST /api/refresh` 暂作兼容。
- RFC 8628 Device Flow 可用：`POST /api/device/code`, `GET /api/device/info`, `POST /api/device/approve`, `POST /api/device/token`; `verification_uri` 指向 React 页面 `/device`。`/api/device/token` 兑换前会重新校验用户封禁状态：有效封禁返回 401 `invalid_grant`，封禁过期按现有登录逻辑自动解除。
- 标准错误格式（RFC 6749）：`{ "error": "<code>", "error_description": "<中文描述>" }`。未捕获异常返回 `500 server_error`。
- CSRF：`/token` `/refresh` `/introspect` `/revoke` `/verify` 在豁免名单中；`DELETE /authorizations/:client_id` **需要** `X-CSRF-Token`。
- 速率限制（按 IP）：`/authorize` `/token` `/refresh` `/introspect` `/revoke` 各 60 次/分钟；`/userinfo` `/user` `/verify` 共享 30 次/分钟（`ratelimit:verify_api`）。

### MindFourm Social / Multiplayer scopes

| Scope | 授权页含义 | Forum 能力 |
|---|---|---|
| `friends.read` | 查看好友 | 好友、好友请求、屏蔽列表与 Realtime 用户流 |
| `presence.read` | 查看在线状态 | 按用户隐私设置读取 Presence、Activity 和好友聚合 |
| `presence.write` | 更新在线状态 | 创建多客户端 Presence Connection、心跳、Rich Activity 与隐私设置 |
| `multiplayer.read` | 查看联机会话 | 读取可见 Session、Peer、Candidate 和能力 |
| `multiplayer.write` | 使用联机功能 | 创建/加入 Session、Candidate 信令、Invite、Join Request、Join Intent 和官方 Relay 请求 |

这 5 个权限均为 sensitive consent scope；应用必须逐项请求，授权后 Forum 仍会执行 Scope、Block、Privacy、Friend、Session 和资源状态策略。Developer Application 还要单独申请 Presence/Multiplayer/Join Intent 客户端能力；相应写 scope 未被管理员批准时，MindAuth 不允许批准对应客户端能力。管理员重新审核已启用应用时，Capabilities 会重置为未批准。

### MDTBBS Cloud Saves scopes

| Scope | 授权页含义 | Forum 能力 |
|---|---|---|
| `game_content.saves.read` | 读取游戏云存档 | 读取当前账户的游戏云存档 |
| `game_content.saves.write` | 写入游戏云存档 | 创建或更新当前账户的游戏云存档 |
| `game_content.saves.delete` | 删除游戏云存档 | 删除当前账户的游戏云存档 |

这 3 个权限均会在 OAuth 授权页标记为敏感权限。Public OAuth client 必须逐项申请并经管理员批准；官方 `/api/native/*` 登录是独立的固定权限流程，新登录签发 `openid profile game_content game_content.saves.read game_content.saves.write game_content.saves.delete`，不接收用户选择的 scope。Native refresh rotation 保留 refresh token 中原有的 scope，因此旧会话不会自动获得新增权限。

---

## 两档接入范围

授权预览、设备授权预览和完成页的 scope 摘要对象增加 `scope`（协议标识），保留原 `name`（显示名称）、`description` 等字段。界面按标识判断两档范围，避免依赖翻译后的名称。

申请和后台使用单一 `forum_access` 选项。仅登录为 `openid profile`，论坛为 `openid profile forum`。`forum` 在签发令牌时附带兼容的论坛/资源/私信/云存档/联机细分 scope；旧细分请求仍受批准范围限制。新论坛应用收到旧论坛 scope 请求时会申请整个论坛组，用户一次确认。旧 token 刷新不扩权，范围关闭后撤销已有授权/令牌；内省和 UserInfo 也核对当前批准范围。官方 Native 设备会话继续使用独立的固定 scope。

## GET /api/authorize

授权端点（RFC 6749 §4.1.1），发起授权码流程。**认证**：浏览器 `session` Cookie（未登录时重定向到登录页）。

| 参数（query） | 必填 | 说明 |
|------|------|------|
| `client_id` | 是 | 应用标识 |
| `redirect_uri` | 是 | 必须匹配应用已注册的一个 URI。HTTPS、自定义 scheme 和内网地址精确匹配；loopback 允许 `localhost`、`127.0.0.1`、`[::1]`，注册端口 `0` 时可匹配该主机上的随机运行时端口 |
| `state` | Public 必填 | 防 CSRF 随机串，原样附加到回调 |
| `scope` | 否 | 空格分隔，必须同时属于系统 scope 与该应用在开发者中心配置的 scope；缺省使用应用配置的全部 scope |
| `response_type` | 否 | 若提供必须为 `code` |
| `code_challenge` | Public 必填 | PKCE challenge = Base64URL(SHA256(code_verifier)) |
| `code_challenge_method` | Public 必填 | 必须是 `S256`；不接受 `plain` |
| `ui_locales` | 否 | 空格分隔的 BCP 47 locale 提示，例如 `ja`、`ru en`。MindAuth 将其保留到登录、注册和授权确认页面；支持 `zh-CN`、`en`、`ru`、`ja`，不支持的值会回退。 |

**响应**（授权端点为 302 重定向，无 JSON）：

- 已登录且 callback 是 HTTPS 或 loopback：`{redirect_uri}?code={code}&state={state}`（保留 redirect_uri 原有 query）
- 已登录且 callback 在 registry 中标记为 `custom_scheme`：先跳至 MindAuth `/oauth/complete` 展示成功或取消后的返回页；用户代理打开客户端时仍交付同一个注册 callback 和相同的 `code` / `state`
- 未登录：`/#/login?redirect_uri=...&client_id=...&client_name=...&ui_locales=...`（携带原 OAuth 参数和生态标识，登录/注册后续跳）

**错误形态**：所有校验错误重定向到本站 React 错误页 `/oauth/error?error={code}&description={desc}`，技术标识与描述默认折叠；**不会**重定向到未验证的 redirect_uri（与 RFC 6749 §4.1.2.1 不同，避免开放重定向）。

| error 码 | 触发条件 |
|------|------|
| `invalid_request` | 缺少 client_id/redirect_uri；客户端要求 PKCE 但缺 code_challenge；method 非 S256 |
| `unsupported_response_type` | response_type 存在且非 `code` |
| `invalid_client` | client_id 未注册 |
| `invalid_redirect` | redirect_uri 与注册值不符（非标准码） |
| `invalid_scope` | scope 不在系统支持列表或不属于该客户端配置范围 |
| `server_error` | 未捕获异常 |

**特殊行为**：Public Client 必须提供不可预测的 `state`。授权码 Redis 存储，**5 分钟 TTL、单次消费**（GETDEL 原子取出）。MindAuth 将 `party_type=first_party` 的官方客户端视为账号自有登录流程，按客户端已批准的 scope 自动授权并记录授权范围，不显示同意页；第三方客户端在用户尚未授予请求 scope 时显示同意页，已授予的 scope 不重复确认，范围扩大时需重新同意；页面只显示一段访问范围说明。授权 scope 写回现有 `authorizations` 记录。

用户界面语言解析顺序为 `ui_locales`、URL 显式语言、账户 `preferred_locale`、MindAuth locale cookie、`Accept-Language`、Client ecosystem 默认值，最后回退到 English。MDTBBS Client 默认 `zh-CN`；`mindustry-club` Client 默认 `en`。登录后的账户语言选择会保存到 `PUT /api/account/preferences` 的 `preferred_locale`。

浏览器专用的 `POST /api/authorize/complete-info` 与 `POST /api/authorize/complete-return` 只用于 `/oauth/complete` 页面，不属于第三方 OAuth API 契约。它们要求已登录 session 和 CSRF 校验，接收 5 分钟有效的随机 handoff ticket；ticket 绑定签发授权的账户。详情端点不返回 callback code；返回端点也只解析服务端保存的、已经通过注册匹配的 custom-scheme callback。HTTPS 与 loopback 不经过完成页。

---

## POST /api/token

令牌端点。`authorization_code` grant 兼容 RFC 6749 §4.1.3；`refresh_token` grant 也通过此路径完成。Confidential Client 使用 `client_id` + `client_secret`；Public Client 不发送 secret。

| 参数（body） | 必填 | 说明 |
|------|------|------|
| `grant_type` | 是 | `authorization_code` 或 `refresh_token` |
| `code` | 授权码 grant 必填 | 授权码 |
| `redirect_uri` | 授权码 grant 必填 | 必须与签发授权码时一致 |
| `refresh_token` | refresh grant 必填 | 当前 refresh token |
| `client_id` | 是 | 应用标识 |
| `client_secret` | Confidential 必填 | Public Client 不拥有 secret，也不能伪造形式 secret |
| `code_verifier` | Public 必填 | 必须匹配授权时的 S256 challenge |

`Idempotency-Key` 是可选请求头。建议每个 refresh grant 都发送唯一 key（16–255 个可见 ASCII 字符，例如随机 UUID），并在同一刷新尝试超时或收到 5xx 时，于 10 分钟内使用相同 key 和原 refresh token 重试；新一轮刷新使用新 key。这样服务端可恢复同一组令牌。未发送 key 的旧客户端仍按原有单次轮换行为刷新，重放已轮换令牌仍会触发撤销策略，但不能恢复超时前的响应。格式错误的非空 key 会在读取/轮换 refresh token 前返回 HTTP 400 `invalid_request`。授权码交换不使用此 header。

**成功响应**（注意：**无** `success` 字段、**无** `user` 对象——用户信息请另调 `/api/userinfo`）：

```json
{
  "access_token": "…",
  "token_type": "Bearer",
  "refresh_token": "…",
  "expires_in": 3600,
  "scope": "openid profile email"
}
```

| error 码 | HTTP | 触发条件 |
|------|------|------|
| `unsupported_grant_type` | 400 | grant_type 不受支持；或存储的 code_challenge_method 非 S256 |
| `invalid_request` | 400 | 缺当前 grant 必需参数；Public Client 缺 code_verifier；refresh grant 提供了格式错误的 Idempotency-Key |
| `invalid_client` | 401 | client_id / Confidential secret 无效，或 Client 未批准/已停用 |
| `invalid_grant` | 401 | code 无效/过期/已使用；code 与 client_id 不匹配；redirect_uri 不匹配；code_verifier 校验失败；授权用户不存在 |
| `temporarily_unavailable` | 503 | 请求带 key 但幂等恢复加密配置缺失，或 access token Redis 写入失败；带 key 的客户端可用原 token/key 重试 |

**特殊行为**：access_token 存 Redis（1h TTL，带 user/client 索引集）；refresh_token 存 MySQL（SHA-256 哈希，30 天）。带 Idempotency-Key 的刷新会将短期恢复响应以 `SECRETS_ENCRYPTION_KEY` 加密后保存在已轮换的 refresh-token 行上；10 分钟恢复窗口结束后不再返回缓存结果，过期密文由定时清理任务删除（默认每小时运行）。未带 key 的刷新不依赖恢复加密配置。

---

## POST /api/refresh（兼容路径）

旧版刷新端点仍调用相同的 refresh rotation 实现；`Idempotency-Key` 可选，行为与 `/api/token` 一致。新客户端应 POST `/api/token` 并使用 `grant_type=refresh_token`。Confidential Client 提供 secret；Public Client 只需 `client_id`。

> **兼容提示：** `/api/refresh` 不会立即删除，但新 SDK 应使用标准 `/api/token`。

| 参数（body） | 必填 | 说明 |
|------|------|------|
| `grant_type` | 是 | 必须为 `refresh_token` |
| `refresh_token` | 是 | 待轮换的刷新令牌 |
| `client_id` | 是 | 应用标识 |
| `client_secret` | Confidential 必填 | Public Client 不发送 |

**成功响应**：与 `/token` 相同结构（access_token / token_type / refresh_token / expires_in / scope）。

| error 码 | HTTP | 触发条件 |
|------|------|------|
| `unsupported_grant_type` | 400 | grant_type 缺失或非 `refresh_token` |
| `invalid_request` | 400 | 缺必需参数；提供了格式错误的 Idempotency-Key。此错误发生在读取 refresh token 前，不会消费或撤销该令牌 |
| `invalid_client` | 401 | 客户端凭证无效 |
| `invalid_grant` | 401 | token 不存在/已撤销/已过期，或用户不存在 |
| `temporarily_unavailable` | 503 | 请求带 key 但幂等恢复加密配置缺失，或 access token Redis 写入失败 |

**特殊行为**：

- **轮换（rotation）**：每次刷新旧 token 立即 `revoked=1` 并签发新 refresh_token，在 MySQL 事务内以 `SELECT … FOR UPDATE` 保证原子性，防并发重复兑换。
- **结果恢复**：相同 refresh token 与相同 Idempotency-Key 在 10 分钟内重试时返回同一组 access/refresh token；`expires_in` 会按该 access token 的原始过期时刻重新计算。恢复前会确认新 refresh token、授权、scope、用户和客户端仍有效。恢复记录包含 bearer token，使用 `SECRETS_ENCRYPTION_KEY` 做 AES-256-GCM 加密并定时清除。
- **Replay 检测**：带 key 的刷新可在 10 分钟内用相同 key 恢复原响应；未带 key 的旧客户端仍可刷新，但重放已轮换令牌会触发原有告警、撤销该 user/client 对的全部 refresh token，并返回 `401 invalid_grant`。使用不同 key 或超过恢复窗口重放也会触发撤销。匹配 key 仍在窗口内、但新 refresh token 或授权已失效时只返回 `invalid_grant`，不会恢复旧结果。怀疑泄漏时也可显式撤销客户端授权。

---

## POST /api/introspect

令牌内省端点（RFC 7662），仅供可信 Resource Server 使用。调用方必须是已批准的 Confidential Client，不能使用 Public Client 凭证探测 token。

| 参数（body） | 必填 | 说明 |
|------|------|------|
| `token` | 是 | access_token 或 refresh_token |
| `client_id` / `client_secret` | 是 | 已批准 Confidential Resource Server 凭证 |

**成功响应**（access token → 含 `exp`；refresh token → `token_type: "refresh_token"`、无 `exp`）：

```json
{ "active": true, "token_type": "Bearer", "scope": "openid profile forum.read", "client_id": "desktop-app", "client_type": "public", "party_type": "third_party", "sub": "1", "exp": 1750000000 }
```

不存在或过期的 token 返回 `{ "active": false }`。普通 Confidential Client 只能内省自己签发的 token；配置为可信 Resource Server 的 `forum` Confidential Client 还可内省第三方 Public Client token，以便 MindFourm 验证论坛 API scope。响应中的 `client_id`、`client_type`、`party_type` 描述 token 的签发客户端，而不是内省调用方。

错误：缺 token → 400 `invalid_request`；缺凭证或凭证错误 → 401 `invalid_client`。

Native Mod access token 的 introspection `client_id` 是 `native_auth_clients.token_audience_client_id` 配置的资源服务器客户端（当前默认 `forum`），所以 MindFourm 继续用自身已配置的 OAuth client credentials 校验标准 Bearer token。Native refresh token 只能通过 `/api/native/refresh` 使用。Native Password Login 不属于 OAuth grant，`/api/token`、`/api/refresh` 的标准契约和 OIDC Discovery 不变。

---

## GET /api/userinfo

UserInfo 端点（OIDC Core §5.3）。**认证**：`Authorization: Bearer {access_token}`。无请求参数。

**成功响应**（按 token 的 scope 过滤 claims）：

| scope | 返回字段 |
|------|------|
| 恒有 | `sub`（字符串化用户 ID） |
| `profile` | `name` `id` `username` `avatar_url` `phone_verified` `phone_verified_at` `phone_masked` `ban_status` `is_muted` `updated_at`（Unix 秒），另有 `custom_fields`（仅公开自定义字段有值时出现） |
| `email` | `email` `email_verified` |

> `updated_at` 现在取自 `users.updated_at`，表示账号资料的最近修改时间（迁移 `023_user_profile_updated_at.sql` 之前建的老数据在迁移时回填为 `created_at`）。

错误：缺失/格式错误的 Authorization 头、token 无效或过期、用户不存在 → 401 `invalid_token`。

---

## GET /api/user（旧版兼容）

供旧版 MindFourm 使用的扁平用户信息端点，**不做 scope 过滤**。新接入请用 `/api/userinfo`。**认证**：`Authorization: Bearer {access_token}`。该端点不属于新第三方接入契约。

**成功响应**：

```json
{ "id": 1, "username": "…", "email": "…", "avatar_url": null, "phone_masked": "138****0000", "phone_verified": true, "phone_verified_at": "…", "created_at": "…" }
```

错误：401 `invalid_token`（同 /userinfo）。

---

## POST /api/revoke

令牌撤销端点（RFC 7009）。Confidential Client 提供 secret；Public Client 可使用 `client_id` 撤销自己的 token。

| 参数（body） | 必填 | 说明 |
|------|------|------|
| `token` | 是 | 待撤销的 access_token 或 refresh_token |
| `token_type_hint` | 否 | 被接收但当前实现**未使用**（两类都会尝试） |
| `client_id` | 是 | 应用标识 |
| `client_secret` | Confidential 必填 | Public Client 不发送 |

**成功响应**：恒为 `{ "success": true }`——token 不存在、或属于其他客户端（拒绝撤销）时也返回成功（RFC 7009 §2.2），防探测。

错误：缺 token → 400 `invalid_request`；凭证缺失/错误 → 401 `invalid_client`。

**特殊行为**：仅撤销**属于请求客户端**的令牌；refresh_token 按 SHA-256 哈希匹配 MySQL 行置 `revoked=1`。

---

## GET /api/authorizations（内部）

列出当前用户已授权的应用。**认证**：`session` Cookie（requireAuth）。非 OAuth 标准端点，供用户 SPA「授权管理」页使用。

**成功响应**：

```json
{ "success": true, "authorizations": [ { "client_id": "forum", "scope": "openid profile email", "last_used_at": "…", "name": "MindFourm" } ] }
```

失败：500 `{ "success": false, "message": "获取授权列表失败" }`。

---

## DELETE /api/authorizations/:client_id（内部）

撤销当前用户对某应用的授权。**认证**：`session` Cookie + `X-CSRF-Token` 头。

**成功响应**：`{ "success": true, "message": "授权已撤销" }`；授权不存在 → 404 `{ "success": false, "message": "授权不存在" }`。

**特殊行为**：删除 `authorizations` 记录、撤销该 user/client 的**全部** refresh_token、并通过 Redis 索引集失效全部 access_token（不用 SCAN）。

---

## POST /api/verify（内部）

会话令牌验证端点（自定义，非 OAuth 标准），供**同域内部服务**直接校验 `session` Cookie 值。**认证**：body 中的 session_token 本身。此端点不属于第三方接入方式；不要读取、传递或验证 MindAuth 浏览器 session Cookie 来实现跨站登录。

| 参数（body） | 必填 | 说明 |
|------|------|------|
| `session_token` | 是 | 用户 `session` Cookie 的原始值 |

**成功响应**：

```json
{ "success": true, "user": { "id": 1, "username": "…", "email": "…", "phone_verified": false, "phone_verified_at": null, "created_at": "…" } }
```

错误：缺 session_token → 400 `invalid_request`；会话无效/过期 → 401 `invalid_grant`。

---

## GET /.well-known/openid-configuration

OIDC Discovery 1.0 / RFC 8414 元数据端点（定义于 `src/app.js`）。无认证。注意：MindAuth 不签发 RS256 ID Token，无 `jwks_uri`；用户信息经 `/api/userinfo` 获取。

新客户端对 Discovery 返回的 `token_endpoint` 使用 `authorization_code` 和 `refresh_token` grants。`/api/refresh` 是向后兼容路径。

**响应**（`baseUrl` 取自 `BASE_URL` 配置）：

```json
{
  "issuer": "{baseUrl}",
  "authorization_endpoint": "{baseUrl}/api/authorize",
  "token_endpoint": "{baseUrl}/api/token",
  "userinfo_endpoint": "{baseUrl}/api/userinfo",
  "revocation_endpoint": "{baseUrl}/api/revoke",
  "introspection_endpoint": "{baseUrl}/api/introspect",
  "response_types_supported": ["code"],
  "subject_types_supported": ["public"],
  "scopes_supported": ["openid", "profile", "email", "forum", "forum.read", "forum.write", "resource.read", "resource.download", "resource.upload", "notification.read", "message.read", "message.write", "friends.read", "presence.read", "presence.write", "multiplayer.read", "multiplayer.write", "game_content.saves.read", "game_content.saves.write", "game_content.saves.delete"],
  "token_endpoint_auth_methods_supported": ["client_secret_post", "none"],
  "code_challenge_methods_supported": ["S256"],
  "grant_types_supported": ["authorization_code", "refresh_token"]
}
```

---

## GET /api/health

健康检查端点（定义于 `src/app.js`）。无认证。健康返回 200，降级返回 503。

- **生产**（NODE_ENV=production）：仅返回 `{ "status": "ok" | "degraded" }`（检查 MySQL + Redis）。
- **开发**：额外返回 `timestamp` `uptime` `version` 与 `services` 明细：`database`（`connected (MySQL)`/`error`）、`redis`（`connected`/`error`）、`email`（`configured`/`not configured`/`error`）。
