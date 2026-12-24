# 라이선스 키 발급 도구 (운영자 전용)

구석메모 Pro 키는 오프라인 Ed25519 서명 키다. 앱(`src-tauri/src/license.rs`)에는 공개 키만
들어 있고, 서명용 **개인 키는 저장소 밖에만** 둔다. 이 도구는 Node(18+) 내장 암호 모듈만 쓴다.

## 키 형식

`GSM1-` + base32(RFC 4648, 패딩 없음)(payload ‖ Ed25519 서명 64바이트).
서명 대상은 `"guseok-memo/license/v1\0" ‖ payload`, payload는 JSON 바이트:

| 필드 | 값 |
|---|---|
| `schema` | 1 (앱이 아는 값보다 크면 거부) |
| `product` | `guseok-memo` |
| `plan` | `pro` 또는 `legacy` |
| `ref` | `o:<주문 ID>` 또는 `e:<소문자 이메일의 sha256 hex>` — **이메일 평문은 넣지 않는다** |
| `issued` | 발급일 `YYYY-MM-DD` |
| `max_major` | 이 키로 쓸 수 있는 최대 메이저 버전(기본 1 = v1.x) |
| `seats` | 표시용 PC 수(기본 3) |

키는 공백·줄바꿈·하이픈·대소문자를 무시하고 읽으므로 메일에 줄바꿈되어도 그대로 붙여 넣으면 된다.

## 1. 키쌍 만들기 (최초 1회 · 키 교체 시)

```
node tools/license/license.mjs keygen --out "%USERPROFILE%\.guseok-license"
```

- `--out`이 이 저장소나 다른 git 작업 트리 안이면 거부한다. 이미 개인 키가 있으면 덮어쓰지 않는다.
- 출력된 공개 키(hex)를 `src-tauri/src/license.rs`의 `PUBLIC_KEY_HEX`에 넣는다.
- 개인 키(`guseok-license-private.pem`)는 오프라인 백업한다. 잃으면 새 키쌍을 만들고 공개 키를 교체해야 하며,
  **교체 전 발급한 키는 새 앱에서 무효가 된다**(앱은 무효 키를 지우지 않고 안내만 표시한다).

## 2. 키 발급

```
node tools/license/license.mjs issue --key "%USERPROFILE%\.guseok-license\guseok-license-private.pem" --order LS-100123
node tools/license/license.mjs issue --email buyer@example.com          # GUSEOK_LICENSE_KEY 환경 변수로 경로 지정 시
```

옵션: `--plan pro|legacy`(기본 pro) · `--issued YYYY-MM-DD`(기본 오늘) · `--max-major 1` · `--seats 3`.
표준 출력에 키 한 줄, 표준 오류에 서명한 payload가 나온다. `--key`/`GUSEOK_LICENSE_KEY` 경로도 저장소 안이면 거부한다.

## 3. 확인

```
node tools/license/license.mjs verify GSM1-...        # license.rs의 PUBLIC_KEY_HEX로 검증
```

## 테스트

`npm test` — 개인 키 경로 가드(이 저장소, 다른 git 저장소의 루트·하위), keygen/issue/verify 왕복,
이메일 해시, 앱(`license.rs`)과의 키 형식 일치를 확인한다. CI에서도 돈다.

## 개인 키를 커밋하지 않는다

`.gitignore`가 `*.pem`, `*.key`, `guseok-license-*`를 막는다. 개인 키는 저장소 밖 경로에서만 읽고 쓰므로
정상 사용으로는 저장소에 들어올 수 없다.
