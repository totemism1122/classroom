# 0032 문서 변환기(LibreOffice)를 파일 볼륨·비밀값이 없는 별도 컨테이너로 (2026-12-29)
상태: 제안 (이슈 211, 리뷰와 사용자 확인 뒤 구현)

## 문제
soffice는 worker 프로세스의 자식이고 같은 uid(1001)다. 악성 문서가 LibreOffice를 뚫으면 다음이 된다.
- `/data/files` 전체(학생 사진 `entry/`, 교사 자료)를 읽고 덮어쓰고 지운다.
- worker의 환경(`/proc/<pid>/environ`)에서 `classroom_worker` 비밀번호를 읽고 db:5432에 접속한다(권한은 ADR 0030의 범위).
- worker에 신호를 보내고, 프로세스를 남겨 뒤에 오는 문서를 엿본다.

지금 있는 방어: 문서는 교사만 올린다. 매크로·링크를 끈 프로필, 120초 제한, `mem_limit`. worker는 `internal: true`인 `worker_net`에만 붙는다(`docker-compose.yml`, `tests/unit/compose-worker.test.ts`). 다만 Docker 문서상 internal 네트워크에서도 게이트웨이 주소의 호스트 서비스에는 닿는다. compose에는 지금 `cap_drop`·`no-new-privileges`·`read_only`가 없다.

## 검토한 안
| 안 | 판단 |
|---|---|
| (가) 같은 컨테이너에서 다른 uid | worker는 root가 아니라 uid를 바꿀 수 없어 setuid-root 도우미(직접 만든 바이너리 또는 sudo)가 필요하다. `no-new-privileges`를 켜면 setuid 상승이 막혀 앞으로도 켤 수 없다. worker는 다른 uid의 프로세스에 신호를 못 보내 시간 초과 종료와 정리도 도우미가 해야 한다. 저장 파일이 기본 권한(다른 사용자 읽기 가능)이라 볼륨 권한을 조이고 작업 폴더를 옮겨야 한다. db로 가는 네트워크는 남는다. 기각 |
| **(나) 변환 전용 컨테이너** | 볼륨·환경·네트워크를 컨테이너 경계로 없앤다. 이미지와 주고받기 절차가 하나 늘어난다. **추천** |
| (다) bubblewrap 등 | Docker 기본 seccomp 프로필은 `CAP_SYS_ADMIN` 없는 프로세스의 `unshare`를 거절하고 `clone`은 네임스페이스 플래그(`CLONE_NEWUSER` 포함, 마스크 `0x7E020000`)가 없을 때만 허용한다. seccomp를 풀거나 권한을 더해야 해서 컨테이너를 약하게 만든다. 기각 |
| (다') Landlock | 위 프로필이 Landlock 시스템 호출은 허용한다. 그러나 전용 실행 도우미가 필요하고 막는 범위가 호스트 커널 버전에 달렸으며(TCP 제한은 더 새 커널) 운영 서버 커널을 아직 모른다. 기각 |
| (라) 학생 첨부 볼륨 분리 | worker의 고아 첨부 정리(ADR 0022)가 `entry/`를 써야 해 worker에는 둘 다 붙는다. (나)에서는 변환기에 파일 볼륨이 아예 없어 나눌 이유가 없다. **하지 않는다** |

## 결정 (추천안)
### 구성
새 서비스 `converter`(`converter/Dockerfile`, LibreOffice·글꼴·node, npm 의존성 없음)를 두고 worker 이미지에서 LibreOffice를 뺀다.
- `network_mode: none`, `read_only: true`, `/tmp`는 크기를 정한 tmpfs, `cap_drop: [ALL]`, `security_opt: [no-new-privileges:true]`, `mem_limit: 1536m`, `pids_limit`.
- 환경은 `TZ`뿐. 볼륨은 교환용 `exchange` 하나뿐이다(파일 볼륨 없음).
- 안에는 두 사용자가 있다. **감시 프로세스**(node, root)가 작업을 받고, **soffice는 전용 uid(1003)** 로 띄운다. 감시 프로세스에 더하는 capability는 `SETUID`·`SETGID`(uid 내리기), `KILL`(정리), `DAC_OVERRIDE`(파일 옮기기)가 상한이다.

root 감시 프로세스를 두는 이유: soffice와 감시 프로세스의 uid가 같으면 뚫린 soffice가 감시 프로세스를 건드려 남고, 뒤의 문서를 읽고 결과를 바꿀 수 있다. uid를 나누면 침해가 그 작업 한 건에서 끝난다.

worker의 `mem_limit`은 512m로 낮춘다(구현 때 실측으로 확정).

### 파일 주고받기
`exchange`의 루트는 `1001:1001`, `0700`이라 soffice(1003)는 들어갈 수 없다. 두 이미지가 같은 소유자·권한으로 `/exchange`를 만들어 어느 쪽이 먼저 붙여도 같게 한다.

1. worker가 `exchange/<uuid>/input.docx|xlsx`를 임시 이름에 쓰고 rename으로 넘긴다. 작업 정보는 확장자뿐이다(원본 이름·DB id를 주지 않는다).
2. 감시 프로세스가 `accepted`를 남기고, 입력 **하나**를 tmpfs의 작업 폴더로 복사한 뒤 1003으로 soffice를 실행한다. 프로필·HOME·TMPDIR·잠금 설정·환경 허용 목록·프로세스 그룹 SIGKILL은 `worker/src/soffice.ts`를 그대로 쓴다.
3. 끝나거나 120초를 넘으면 `kill(-1, SIGKILL)`로 남은 프로세스를 모두 죽인다(감시 프로세스 자신과 PID 1은 제외된다). 죽인 **뒤에** 결과를 읽으므로 읽는 사이에 바꿔치기할 수 없다.
4. 감시 프로세스는 `out/`이 실제 디렉터리, `input.pdf`가 일반 파일(링크를 따라가지 않음)이고 200MiB 이하일 때만 `exchange`로 옮기고 결과 파일(성공·시간 초과·오류와 stderr 끝부분)을 남긴다. 이어서 `/tmp`와 `/dev/shm`을 비운다.
5. worker는 결과를 믿지 않는다. 링크를 따라가지 않고 열어 일반 파일·크기·`%PDF-`를 다시 확인하고 `FILES_DIR/.tmp`로 **복사**한 뒤 확정한다(다른 볼륨이라 rename은 EXDEV로 실패한다). `exchange`의 작업 폴더는 `finally`에서 지우고, worker는 시작할 때 `exchange`를 비운다.

실패 처리:
- `accepted`가 정해진 시간 안에 없으면(변환기가 안 떠 있음) `failed`로 끝내지 않고 예외를 던져 다시 시도한다. 배포 실수로 올린 파일이 모두 `failed`가 되지 않게 한다.
- `accepted` 뒤에 결과가 제한 시간 + 여유 안에 없으면 `failed`.
- 동시 변환은 1건을 유지한다. 늘리려면 작업마다 uid가 달라야 하므로 ADR을 고친다.

### 개발과 운영 구분
`Converter` 인터페이스는 그대로다. `CONVERTER_DIR`이 있으면 교환 폴더 방식, 없으면 지금처럼 `soffice`를 직접 실행한다(맥 개발, 단위 시험). 운영 이미지(`CLASSROOM_RUNTIME=production-image`)의 worker는 `CONVERTER_DIR`이 없으면 시작을 거부한다. 맥 개발에는 이 격리가 없다(실제 학생 자료를 두지 않는 환경).

## 막히는 것과 남는 것 (뚫린 soffice 기준)
| 대상 | 지금 | 이 결정 뒤 |
|---|---|---|
| 학생 사진 읽기·쓰기 | 가능 | **막힘**(볼륨 없음) |
| 교사 자료 읽기·쓰기 | 가능 | **막힘**. 지금 변환 중인 문서 한 건의 복사본만 보인다 |
| worker 환경변수·`/proc/<pid>/environ` | 가능 | **막힘**(다른 컨테이너, 비밀값 없음) |
| DB 접속 | 가능 | **막힘**(네트워크·비밀번호 없음) |
| 외부 네트워크, 호스트 게이트웨이 | 외부는 막힘, 호스트 서비스는 가능 | **둘 다 막힘**(`network_mode: none`) |
| 다른 변환 작업의 파일 | 가능 | **막힘**(`exchange` 접근 불가, 작업 뒤 프로세스·tmpfs 정리) |
| 프로세스 신호 | worker에 가능 | **자기 작업의 프로세스뿐** |

남는 것:
- 그 문서의 변환본을 원하는 내용으로 만들 수 있고 학생 화면의 PDF.js가 그것을 연다(형식·크기 검사만 한다).
- 커널·컨테이너 런타임 취약점을 통한 탈출(커널을 공유한다).
- 그 작업의 메모리·CPU 소모(상한과 시간 제한 안).
- 감시 프로세스(root)의 버그. 입력은 작업 폴더의 파일뿐이며 작게 유지한다.
- IPC 객체(SysV·POSIX mqueue)는 정리하지 않아 다음 작업까지 남을 수 있다. 코드는 남지 않는다.
- soffice가 아니라 **worker(node) 자체**가 뚫리면 파일 볼륨 전체에 닿는다. 이 결정의 범위가 아니다.

## 배포 영향
- 이미지: app·worker·converter 3개 빌드(+ 일회성 migrate). LibreOffice 층이 worker에서 converter로 옮겨 가므로 디스크 증가는 작을 것으로 추정(미측정).
- 메모리: 상한 합이 1.5GB에서 2GB로 늘지만 실제 사용 증가는 대기 중인 감시 프로세스 정도로 추정한다(40~60MB, 미측정). 지금 측정값은 worker 기동 직후 141MB, 작은 파일 변환 최대 546MB다(deploy-checklist 12절). 스왑 2GB 전제는 그대로다.
- 명령: 첫 배포·업데이트 명령(`docker compose build`, `run --rm --build migrate`, `up -d`)은 바뀌지 않는다. `docker compose ps`의 상시 서비스가 4개에서 5개가 된다.
- 볼륨: 기존 `files`·`pgdata`의 소유자와 내용은 바꾸지 않는다. 새 `exchange`는 백업 대상이 아니다.
- DB 스키마·API는 바뀌지 않는다. 컨테이너 구성이 바뀌므로 채택 뒤 구현 PR에서 ADR 0018 3절, ARCHITECTURE 1절, deploy-checklist 0·6·12절을 고친다.

## 변환 형식
지금 변환하는 것은 docx·xlsx뿐이다. hwp·hwpx는 원본 내려받기이고 pptx는 업로드 허용 형식이 아니다(ADR 0018 3절). 이 결정은 그 범위를 바꾸지 않는다. 이슈 211 완료 기준의 "hwp 변환"은 해당하는 기능이 없다.

## 시험 계획 (구현 PR)
CI의 `soffice` 작업에서 compose로 **운영 이미지**의 converter·worker·db를 띄운다(이미지는 gha 캐시로 빌드).
- 침해 흉내: 시험용 override가 `/usr/local/bin/soffice`에 탐침 스크립트를 붙여, 감시 프로세스가 실제와 같은 방식으로 실행하게 한다. 운영 코드에 시험용 스위치를 두지 않는다.
- 탐침이 실패해야 하는 것: 학생 첨부 경로 읽기·쓰기, `/exchange` 읽기, 다른 프로세스의 environ에서 `DATABASE_URL` 찾기, db:5432·외부 주소 접속, 감시 프로세스에 신호, 루트 파일 시스템 쓰기.
- 대조: 같은 탐침이 worker 컨테이너에서는 파일을 읽는다(탐침이 헛돌지 않는다).
- 잔존: 탐침이 남긴 백그라운드 프로세스·`/tmp`·`/dev/shm` 파일이 다음 작업에 없다.
- 결과 검사: 심볼릭 링크·FIFO·너무 큰 출력·pdf가 아닌 출력은 `failed`.
- 실제 변환: docx·xlsx가 `ready`, 시간 초과는 `failed` 뒤 다음 작업 성공, 변환기가 멈춰 있으면 `queued` 유지. 운영 버전(bookworm의 LibreOffice)으로 돌므로 ADR 0018의 "CI와 운영 버전이 다르다"는 한계도 줄어든다.
- 단위 시험: 교환 프로토콜(가짜 soffice), compose 정적 검사(`network_mode: none`·볼륨·환경·capability).

## 확인한 것과 못 한 것
확인(코드·공식 문서): 현재 uid·볼륨·환경·네트워크 구성, 변환 대상 형식, Docker 기본 seccomp 프로필의 `clone`·`unshare`·Landlock 규칙(moby/profiles `seccomp/default.json`), internal 네트워크에서 게이트웨이 접근(Docker `network create` 문서), Linux `kill(-1)`의 대상(man 2 kill).

못 함(Docker를 켜지 않았다. 구현 때 CI로 확인):
- 현재 구성에서 soffice가 worker의 environ·파일을 실제로 읽는 것(같은 uid라는 Linux 권한 규칙에서 추론).
- `read_only`·capability 4개 상한·`no-new-privileges`에서 LibreOffice가 변환에 성공하는 것, 필요한 tmpfs 크기.
- `network_mode: none`에서의 변환, 새 볼륨의 소유자·권한 초기화.
- 메모리·이미지 크기·빌드 시간. 실제 서버(amd64)의 값.

## 참고 문서
- https://docs.docker.com/engine/security/seccomp/
- https://raw.githubusercontent.com/moby/profiles/main/seccomp/default.json
- https://docs.docker.com/reference/cli/docker/network/create/
- https://man7.org/linux/man-pages/man2/kill.2.html
