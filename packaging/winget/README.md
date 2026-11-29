# winget 매니페스트 (초안)

`manifests/g/Guseok/GuseokMemo/<버전>/` 은 [winget-pkgs](https://github.com/microsoft/winget-pkgs) 에 낼 매니페스트 초안입니다(스키마 1.9.0, 설치 형식 nullsoft·사용자 범위).

## 제출 전에

1. **코드 서명된 설치 파일**이 공개 릴리스 저장소에 올라가 있어야 합니다(서명 없는 설치 파일은 SmartScreen·검증 단계에서 문제가 됩니다). `docs/RELEASING.md` 참고.
2. 폴더 이름과 `PackageVersion`, `InstallerUrl` 을 새 버전으로 바꿉니다.
3. `InstallerSha256` 을 실제 해시로 바꿉니다: `winget hash GuseokMemo_<버전>_x64-setup.exe`
4. `〔운영자 입력…〕` 자리(게시자·URL·EULA·개인정보 URL·출시일)를 채웁니다. `Publisher` 는 코드 서명 인증서의 이름과 같게 둡니다.
5. `PackageIdentifier`(`Guseok.GuseokMemo`)는 한 번 정하면 바꾸기 어렵습니다. 제품 이름을 바꿀 계획이면 먼저 정합니다.
6. 검증: `winget validate --manifest <폴더>` → `winget install --manifest <폴더>` (테스트 PC에서)
7. 제출: `wingetcreate submit <폴더>` 또는 winget-pkgs 에 직접 PR.

새 버전부터는 `wingetcreate update Guseok.GuseokMemo --version <버전> --urls <설치 파일 URL> --submit` 으로 갱신할 수 있습니다.
