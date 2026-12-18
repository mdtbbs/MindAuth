# MindAuth 第三方 OAuth API 接入指南

应用申请只有「接入论坛功能」一个可选项：关闭时仅登录/基本资料（`openid profile`），开启并审核通过后统一调用公开论坛功能（`openid profile forum`）。不需要逐项申请发帖、资源、私信、云存档和联机权限。Public Client 指南见 [public-client-pkce.md](public-client-pkce.md)。以下服务端接入保留既有 OAuth 协议；旧细分 token 不会在刷新时自动扩权。


本文保留服务端 Confidential Client 的接入说明。Android、桌面、游戏 Mod、纯浏览器应用和第三方启动器应阅读 [Public Client PKCE 指南](public-client-pkce.md)：它们通过系统浏览器登录，不持有 `client_secret`。

> **维护提示：** 修改 `src/routes/oauth.js`、`src/modules/oauth/*` 或 OIDC Discovery 元数据时，需同步更新本文和 [API 参考](api/oauth.md)。

## 接入前先确认

- 服务端网站可使用 Confidential Client + PKCE S256，`client_secret` 只留在后端。
- 公开二进制或浏览器 bundle 使用开发者中心即时启用的 Public Client。手机号已验证的用户可以自助创建；Public Client 直接以 `client_id` + authorization code + verifier 调 `/api/token`，无 `client_secret`。
- MindAuth 发布 OIDC Discovery 元数据和 UserInfo，但**不签发 ID Token，也不提供 JWKS**。需要验证签名 ID Token 的 OIDC 客户端不能直接使用当前契约；登录后应由后端调用 UserInfo，并以 `issuer + sub` 作为外部用户标识。
- `/api/native/*` 与 `/api/v1/native/*` 是预先登记的第一方客户端接口，不是第三方 OAuth 接口。其他应用不得收集 MindAuth 密码或调用 Native Password Login。官方 Mod 的 `/api/native/refresh` 可选使用 `Idempotency-Key` 恢复超时结果，其设备会话重放规则见 [认证 API 参考](api/auth.md)。
- RFC 8628 Device Flow 保持可用，验证页为 React 路由 `/device`；设备码、授权与轮询接口见 [OAuth API 参考](api/oauth.md)。有效封禁账号在兑换设备令牌时返回 401 `invalid_grant`。
- MDTBBS 好友 Presence 与 Multiplayer API 使用 `friends.read`、`presence.read`、`presence.write`、`multiplayer.read`、`multiplayer.write`；这些是敏感权限。Public Client 自助创建后进入审核。使用 Presence/Multiplayer 的应用还要申报并获批客户端能力，Launcher URI 仅在 `supports_join_intent` 与启动 URI 模板都审核通过后公开。字段与流程见[开发者应用目录 API](api/developer-applications.md)。
- MDTBBS 游戏云存档 API 使用 `game_content.saves.read`、`game_content.saves.write` 和 `game_content.saves.delete`。第三方 OAuth 应用需逐项申请并由管理员批准。官方 Mindustry Mod 的新 Native 登录会固定签发这三个 scope；登录请求不能自行选择 scope，已有 Native 会话刷新时仍保留其原始 scope。

## 1. 注册 OAuth 应用

Confidential Client 由 MindAuth 管理员创建。Public Client 在 MindAuth 开发者中心自助创建后进入管理员审核；服务端校验 HTTPS、内网或 localhost HTTP、自定义 scheme 和 scope 白名单。回调不会由 MindAuth 服务端主动请求，授权时仍须与已登记 URI 精确匹配。详见 [PKCE 指南](public-client-pkce.md) 与[开发者应用目录 API](api/developer-applications.md)。

取得以下配置后，将密钥放在服务端密钥管理或环境变量中：

| 配置 | 用途 |
|---|---|
| `client_id` | 客户端公开标识 |
| `client_secret` | 仅 Confidential Client 的服务端凭证；Public Client 不存在该字段 |
| `redirect_uri` | 注册过的回调地址 |
| MindAuth issuer | 部署方提供的认证服务根地址，例如 `https://auth.example.com` |

Confidential Client 可配置 `require_pkce`。Public Client 强制要求 PKCE。MindAuth 只接受 `S256`，不接受 `plain`。

## 2. 发现端点

向 `{issuer}/.well-known/openid-configuration` 发起 GET 请求，可读取授权、token、userinfo、撤销和内省端点。使用返回的端点 URL，避免在应用中散落硬编码地址。

当前实现有两个需要适配的地方：

1. 新客户端在 Discovery 返回的 `/api/token` 使用 `authorization_code` 和 `refresh_token` grant；旧 `/api/refresh` 暂时兼容。
2. MindAuth 不返回 `id_token` 或 `jwks_uri`。用户资料需通过 UserInfo 获取。

## 3. 登录流程

1. 客户端创建不可预测的 `state` 和 PKCE `code_verifier`。服务端应用可把它们保存在与浏览器会话绑定的服务端 session；Public Client 应在客户端内存或受保护存储中保管 verifier。
2. 计算 `code_challenge = BASE64URL(SHA256(code_verifier))`，将浏览器重定向到 `/api/authorize`。
3. MindAuth 要求用户登录后，把浏览器重定向到注册的回调地址，并附上一次性 `code` 和原样返回的 `state`。回调地址已有的查询参数会保留。HTTPS 与 localhost loopback 继续直接跳转；登记为 custom scheme 的 Native App 会先显示 MindAuth 授权完成页，再尝试打开同一个注册回调。客户端收到的 OAuth 参数不变。
4. 客户端校验 `state`，然后把 `code`、`client_id`、`redirect_uri` 和 `code_verifier` POST 到 `/api/token`。只有 Confidential Client 同时提交后端 secret。
5. 客户端用返回的 `access_token` 调用 MindFourm `/api/v1/*`；服务端网站可继续调用 `/api/userinfo` 并建立本地 session。

授权码有效期为 5 分钟且只能兑换一次。`state` 应当随机、单次使用，并在回调时与发起登录的服务端会话比对。
第三方客户端首次请求或增加尚未授权的 scope 时，MindAuth 会显示授权确认页；已登记为 `first_party` 的官方账号客户端会自动授予该客户端已批准的请求 scope。

custom-scheme 完成页的返回按钮由 MindAuth 按已登记的 callback 生成，不需要客户端增加新的 callback 或修改 PKCE/state 处理。浏览器禁止自动唤起时，用户可以在完成页再次打开客户端；客户端仍应按原流程验证 `state` 并兑换一次性授权码。

## 4. Node.js / Express Confidential Client 示例

以下示例只演示持有服务端密钥的网站。公开桌面或移动应用不要复制 `client_secret` 代码，改用 [Public Client PKCE 指南](public-client-pkce.md)。示例假设 Express 已配置**服务端 session 存储**和 HTTPS 安全 Cookie。

```js
import { createHash, randomBytes } from 'node:crypto';

const ISSUER = process.env.MINDAUTH_ISSUER; // 例如 https://auth.example.com
const CLIENT_ID = process.env.MINDAUTH_CLIENT_ID;
const CLIENT_SECRET = process.env.MINDAUTH_CLIENT_SECRET; // 仅服务端
const REDIRECT_URI = 'https://app.example.com/oauth/callback';

const discoveryResponse = await fetch(new URL('/.well-known/openid-configuration', ISSUER));
if (!discoveryResponse.ok) throw new Error('MindAuth Discovery 请求失败');
const discovery = await discoveryResponse.json();
if (discovery.issuer !== ISSUER) throw new Error('MindAuth issuer 不匹配');

app.get('/login', (req, res) => {
  const state = randomBytes(32).toString('base64url');
  // 32 随机字节编码后为 43 字符，符合 PKCE verifier 长度要求。
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');

  req.session.oauth = { state, codeVerifier };

  const authorizeUrl = new URL(discovery.authorization_endpoint);
  authorizeUrl.search = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    scope: 'openid profile email',
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  }).toString();

  res.redirect(authorizeUrl.toString());
});

app.get('/oauth/callback', async (req, res, next) => {
  try {
    const pending = req.session.oauth;
    delete req.session.oauth; // state/verifier 只允许使用一次

    const { code, state } = req.query;
    if (!pending || typeof state !== 'string' || state !== pending.state) {
      return res.status(400).send('OAuth state 校验失败');
    }
    if (typeof code !== 'string') {
      return res.status(400).send('回调缺少授权码');
    }

    const tokenResponse = await fetch(discovery.token_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code,
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        redirect_uri: REDIRECT_URI,
        code_verifier: pending.codeVerifier,
      }),
    });
    const tokens = await tokenResponse.json();
    if (!tokenResponse.ok) {
      console.error('MindAuth token exchange failed:', tokens.error);
      return res.status(401).send('MindAuth 登录失败，请重新发起登录');
    }

    const userInfoResponse = await fetch(discovery.userinfo_endpoint, {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    const claims = await userInfoResponse.json();
    if (!userInfoResponse.ok || !claims.sub) {
      return res.status(401).send('无法读取 MindAuth 用户资料');
    }

    // 登录成功后重新生成 session ID，避免 session fixation。
    await new Promise((resolve, reject) => {
      req.session.regenerate((error) => error ? reject(error) : resolve());
    });

    // 按 issuer + sub 查找/创建本地账号；只保存应用所需资料。
    // 如需保留 token，应使用受保护的服务端存储。
    req.session.user = {
      issuer: ISSUER,
      sub: claims.sub,
      username: claims.username,
      email: claims.email,
    };
    await new Promise((resolve, reject) => {
      req.session.save((error) => error ? reject(error) : resolve());
    });
    res.redirect('/');
  } catch (error) {
    next(error);
  }
});
```

确保回调 URL 不会记录或转发 `code`、`state` 等查询参数；兑换成功后立即跳转到不带 OAuth 参数的站内页面。实际部署还应配置安全 Cookie 属性。

## 5. 令牌和用户资料

### 兑换授权码

`POST {issuer}/api/token`，请求体为 JSON 或 `application/x-www-form-urlencoded`（RFC 6749 §4.1.3 要求支持后者，二者等价）：

> 其他端点（如 `/api/refresh`、`/api/revoke`、`/api/introspect`）与设备流程端点同样接受这两种编码。其余业务 API 仅接受 JSON。

下面的请求体演示 Confidential Client。Public Client 不发送 `client_secret`，并必须额外发送发起登录时保存的 `redirect_uri`；具体字段见 [Public Client 指南](public-client-pkce.md)。

```json
{
  "grant_type": "authorization_code",
  "code": "callback 中的一次性授权码",
  "client_id": "客户端标识",
  "client_secret": "仅服务端持有的客户端密钥",
  "redirect_uri": "https://app.example.com/oauth/callback",
  "code_verifier": "发起授权时暂存的原始 verifier"
}
```

成功返回 `access_token`、`token_type`、`refresh_token`、`expires_in` 和 `scope`，不含用户对象。授权码使用 PKCE 时 `code_verifier` 必填。

### 读取 UserInfo

调用 `GET {issuer}/api/userinfo` 并发送 `Authorization: Bearer {access_token}`。响应字段由授权 scope 决定：`sub` 始终存在；`profile` 提供用户资料；`email` 提供 `email` 和 `email_verified`。只申请和保存业务确实需要的 scope 与字段。完整 claim 清单见 [OAuth / OIDC API 参考](api/oauth.md)。

### 刷新与撤销

- access token 默认有效 1 小时；refresh token 默认有效 30 天。新客户端在 `POST {issuer}/api/token` 使用 `grant_type: "refresh_token"`；旧 `POST {issuer}/api/refresh` 保持兼容。Public Client 只发送 `client_id` 与 `refresh_token`，Confidential Client 还发送 `client_secret`。
- 每次刷新都会轮换 refresh token。建议发送唯一的 `Idempotency-Key`（16–255 个可见 ASCII 字符，例如随机 UUID），并在超时或 5xx 时于 10 分钟内用相同 key 和原 refresh token 重试；服务端会返回相同的 access/refresh token，`expires_in` 表示原 access token 的剩余寿命。未带 key 的旧客户端仍可按原有单次轮换行为刷新，但不能恢复超时前结果，重放旧 token 会触发原有撤销策略。格式错误的非空 key 会在读取 refresh token 前返回 `400 invalid_request`，不消费或撤销该令牌。已轮换 token 被不同 key 或窗口外重放会返回 `invalid_grant` 并撤销该 user/client 对的全部 refresh token；若新 refresh token 或授权已失效，同 key 重试也会返回 `invalid_grant`，但不会恢复旧结果。怀疑凭证泄漏时也可显式撤销客户端授权。
- Public Client 可用 `client_id` 调用 `POST {issuer}/api/revoke` 撤销属于自己的 token。`/api/introspect` 仅供 Confidential Resource Server 使用。完整请求和响应见 [OAuth / OIDC API 参考](api/oauth.md)。
- MindAuth 的浏览器退出不会自动清除第三方应用的本地 session。第三方需自行结束本地 session；若保存了 OAuth token，也应按产品退出策略撤销它们。

## 6. 常见错误与安全边界

| 情况 | 处理方式 |
|---|---|
| `invalid_redirect` | 确认请求中的 `redirect_uri` 与应用登记规则匹配。授权请求校验失败会显示 MindAuth 自己的错误页，不会把错误重定向到未验证的回调地址。 |
| `invalid_grant` | 授权码可能已过期、已使用、发给另一个客户端，或 PKCE verifier 不匹配；重新发起整个登录流程。 |
| `invalid_client` | 检查应用是否已批准且未停用；Confidential Client 检查服务端 secret。Public Client 不发送 secret。 |
| UserInfo 返回 `invalid_token` | access token 无效或过期；按需使用 refresh token 轮换，失败时重新登录。 |

不要把以下内容当作第三方 OAuth 接入方式：

- `POST /api/verify`：内部 session-token 校验接口，不是跨域登录方案；不要从浏览器读取或转交 MindAuth session Cookie。
- `GET /api/user`：旧版兼容端点。新接入应使用按 scope 过滤的 `/api/userinfo`。
- `/api/native/*` 与 `/api/v1/native/*`：仅预先登记的第一方客户端使用，不得让第三方应用收集 MindAuth 用户密码。

## 相关文档

- [OAuth / OIDC API 参考](api/oauth.md)：稳定外部端点的参数、响应与错误码，并区分内部和旧版端点。
- [Public Client PKCE 指南](public-client-pkce.md)：桌面、移动、Mod 和浏览器原生应用接入。
- [API 总索引](api/README.md)：认证方式、错误格式和全量端点索引。
