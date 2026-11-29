# 릴리스 · 코드 서명 · 저장소 이전

릴리스는 `.github/workflows/release.yml` 이 만든다. 태그 `v*` 를 푸시하면 Windows 설치 파일(NSIS)을 빌드해
**공개 릴리스 저장소** `Logic-k/GuseokMemo-releases` 의 GitHub Release 로 올리고, 업데이트용 `latest.json` 을 함께 올린다.

## 1. 저장소 이름이 들어 있는 곳

공개 릴리스 저장소 이름을 바꿀 때는 아래를 함께 고친다. release.yml 의 `Check updater endpoint` 단계가 앞의 두 곳이 어긋나면 빌드를 멈춘다.

| 곳 | 내용 |
|---|---|
| `.github/workflows/release.yml` `env.RELEASES_REPO` | 릴리스를 올릴 저장소 (기준값) |
| `src-tauri/tauri.conf.json` `plugins.updater.endpoints` | 앱이 업데이트를 확인하는 주소 `https://github.com/<RELEASES_REPO>/releases/latest/download/latest.json` |
| `README.md`, `packaging/winget/…installer.yaml` | 설치 파일 다운로드 링크 |

## 2. 시크릿

| 시크릿 | 필요 | 내용 |
|---|---|---|
| `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | 필수 | 업데이트 패키지 minisign 서명 키(`~/.tauri/guseok-memo.key`). 바꾸면 기존 설치본이 업데이트를 받지 못한다 |
| `RELEASES_REPO_TOKEN` | 권장 | 공개 릴리스 저장소에 Release 를 만들 수 있는 fine-grained 토큰(해당 저장소만, Contents: Read and write). **없으면 이 저장소에 올리고 경고**를 남긴다 — 이 경우 앱 업데이트로는 배포되지 않는다 |
| `WINDOWS_SIGN_MODE` 외 | 선택 | Authenticode 코드 서명(아래 3절). **없으면 서명 없이 빌드하고 경고**를 남긴다 |

## 3. Authenticode 코드 서명

서명이 없으면 설치할 때 SmartScreen "알 수 없는 게시자" 경고가 뜨고, Microsoft Store·winget 제출에도 불리하다.

- Microsoft **Azure Artifact Signing**(구 Trusted Signing)은 개인 신원 검증이 미국·캐나다에만 열려 있어 한국 개인 사업자는 현재 쓸 수 없는 것으로 확인됐다.
- 그래서 **OV 코드 서명 인증서**를 산다. 2023년 6월부터 OV 인증서의 개인 키는 하드웨어(HSM·토큰)에만 둘 수 있으므로, CI 에서 쓰려면
  **클라우드 HSM 형**(예: DigiCert KeyLocker, SSL.com eSigner, Sectigo·GlobalSign 의 클라우드 서명)을 고른다.
- 인증서의 게시자 이름은 사업자등록 상호와 같아야 하며, winget `Publisher` 도 그 이름으로 맞춘다(`bundle.publisher` 는 7절 이유로 그대로 둔다).

release.yml 은 서명 시크릿이 있으면 `bundle.windows.signCommand` 로 `scripts/sign-windows.ps1` 을 연결한다.
Tauri 가 앱 실행 파일, 설치 파일, 제거 프로그램을 하나씩 이 스크립트로 서명하고, 업데이트용 minisign 서명은 Authenticode 서명이 끝난 설치 파일로 만든다.

| `WINDOWS_SIGN_MODE` | 추가 시크릿 | 쓰는 경우 |
|---|---|---|
| `signtool` | `WINDOWS_SIGN_CERT_SHA1` (인증서 지문), 선택 `WINDOWS_SIGN_TIMESTAMP_URL` | HSM 클라이언트가 인증서를 Windows 인증서 저장소에 연결하는 공급자. **DigiCert KeyLocker** 는 `SM_HOST`, `SM_API_KEY`, `SM_CLIENT_CERT_FILE_B64`(클라이언트 인증서 .p12 를 base64), `SM_CLIENT_CERT_PASSWORD` 를 더 넣으면 워크플로가 클라이언트를 설치하고 인증서를 동기화한다 |
| `command` | `WINDOWS_SIGN_COMMAND` — 파일 자리에 `{file}` 을 쓴 명령줄 | 공급자 전용 도구(예: SSL.com eSigner `CodeSignTool`)를 직접 부를 때 |

서명 단계는 파일마다 `Get-AuthenticodeSignature` 로 결과를 확인하고, 유효하지 않으면 빌드를 멈춘다.
서명하지 않은 빌드는 작업 요약과 주석(`Unsigned build` 경고)으로 표시된다.

## 4. 릴리스 순서

1. 버전 올리기: `package.json`, `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json` 의 `version` 을 같게.
2. (선택) 변경 내용: `release-notes/v<버전>.md` 를 쓰면 Release 본문과 앱의 업데이트 확인 창에 그대로 나온다. 없으면 기본 문구.
3. 의존성을 바꿨다면 `npm run notices` 로 `THIRD-PARTY-NOTICES.txt` 를 다시 만들어 커밋한다(`npm run notices:check`, CI 가 어긋남을 잡는다).
4. `git tag v<버전> && git push origin v<버전>`
5. Actions 결과에서 `Unsigned build`·`Release repository` 경고가 없는지 확인한다.

워크플로는 빌드 전에 `cargo deny check licenses`(GPL 계열 차단)와 제3자 고지 재생성을 한다.

## 5. 소스 저장소 비공개 전환 (운영자 결정 C3)

v0.3.x 설치본은 **소스 저장소** `Logic-k/GuseokMemo` 의 `latest.json` 을 본다. 소스 저장소를 바로 비공개로 돌리면 기존 사용자는 업데이트가 끊긴다.
그래서 새 엔드포인트를 담은 버전(브리지 릴리스)을 기존 저장소에도 한 번 게시하고, 사용자가 그것을 받을 시간을 둔 뒤 전환한다.

1. **공개 릴리스 저장소 만들기** — `Logic-k/GuseokMemo-releases`(Public). 기본 브랜치 `main` 에 README 하나를 커밋해 둔다
   (릴리스 태그가 이 브랜치에 만들어진다). 소스 코드는 넣지 않는다.
2. **시크릿 등록** — 소스 저장소에 `RELEASES_REPO_TOKEN`(공개 릴리스 저장소 Contents: Read and write). 서명 시크릿이 준비됐으면 함께.
3. **브리지 릴리스** — 새 엔드포인트가 들어간 버전(이 변경이 포함된 첫 버전)의 태그를 푸시한다. 공개 릴리스 저장소에 Release 가 생긴다.
   이어서 Actions → release → **Run workflow** 에서 *Use workflow from* 을 **그 태그**로 고르고 `bridge` 를 체크해 실행한다.
   같은 설치 파일·`latest.json` 이 소스 저장소의 Release 로도 게시되어, v0.3.x 앱이 이 버전을 발견한다.
   (태그 푸시 실행과 수동 실행이 같은 태그로 두 번 빌드된다. 수동 실행의 공개 저장소 업로드는 이미 있는 Release 에 자산을 덮어쓴다.)
4. **기다리기** — 기존 사용자가 브리지 버전으로 업데이트할 시간을 둔다(앱은 실행할 때마다 확인하고 설치 여부를 묻는다).
5. **소스 저장소 비공개 전환** — 그 뒤에 `Logic-k/GuseokMemo` 를 Private 으로 바꾼다. 이후 릴리스는 공개 릴리스 저장소에만 올라간다.
   비공개 전환 전에 공개 이력(과거 커밋)에 남은 내용은 전환으로만 실질적으로 정리된다.

## 6. 로컬에서 설치 파일 만들기

```powershell
npm ci
npx tauri build --config '{"bundle":{"createUpdaterArtifacts":false}}'   # 업데이트 서명 키 없이
# → src-tauri/target/release/bundle/nsis/GuseokMemo_<버전>_x64-setup.exe (EULA 동의 화면 포함)
```

## 7. 설치 프로그램 메타데이터 주의

- `bundle.publisher` 는 **`guseok` 으로 고정**한다. NSIS 설치 프로그램은 이 값으로 `HKCU\Software\<publisher>\GuseokMemo` 에서
  기존 설치 폴더를 찾아 이전 버전의 제거 프로그램에 넘긴다. v0.3.x 는 `guseok`(identifier 의 두 번째 마디)으로 설치됐으므로,
  값을 바꾸면 업데이트 때 기존 설치 폴더를 찾지 못한다. "앱 및 기능"에 보이는 게시자 이름을 바꾸려면 레지스트리 이전 절차를 먼저 만든다.
- SmartScreen·서명 정보에 보이는 게시자는 이 값이 아니라 **코드 서명 인증서의 이름**이다.
- `identifier`(`com.guseok.memo`)와 `productName`(`GuseokMemo`)도 데이터 폴더·설치 폴더·제거 정보 키에 쓰이므로 바꾸지 않는다.
- 설치 화면의 EULA 동의 페이지는 `bundle.licenseFile`(`docs/legal/EULA.md`), 설치 폴더의 `legal\` 에는 EULA·개인정보 처리방침·환불 정책·제3자 고지가 들어간다.
