# 0032 문서 변환기(LibreOffice)를 파일 볼륨·비밀값이 없는 별도 컨테이너로 (2026-12-29)
상태: 채택(2026-12-29) (이슈 211)

## 문제
soffice는 worker의 자식이고 같은 uid(1001)다. 악성 문서가 LibreOffice를 뚫으면 `/data/files` 전체(학생 사진 `entry/`, 교사 자료)를 읽고 지우고, `/proc/<pid>/environ`에서 `classroom_worker` 비밀번호를 읽어 db에 접속하고(권한은 ADR 0030 범위), 프로세스를 남겨 뒤의 문서를 엿볼 수 있다. 문서는 교사만 올리고, 매크로·링크를 끈 프로필과 120초 제한·`mem_limit`이 있다. worker는 `internal: true` 네트워크에만 붙지만 internal 네트워크에서도 게이트웨이 주소의 호스트 서비스에는 닿는다. compose에는 `cap_drop`·`no-new-privileges`·`read_only`가 없다.

## 검토한 안
| 안 | 판단 |
|---|---|
| (가) 같은 컨테이너에서 다른 uid | 컨테이너를 root로 시작해 worker를 1001, soffice를 1003으로 내려 띄우면 된다(setuid 도우미 불필요). 그러나 root 프로세스가 DB 비밀번호·파일 볼륨과 한 컨테이너에 있고, db로 가는 네트워크가 남고, 파일 볼륨 권한을 조여야 한다. 아끼는 것은 서비스 하나뿐이다. 기각 |
| **(나) 변환 전용 컨테이너, 안에서 uid 분리** | 볼륨·환경·네트워크가 컨테이너 경계로 없어진다. **채택** |
| (마) (나)를 전부 비root로 | root가 없지만 뚫린 soffice가 감시 프로세스와 같은 uid다. 예를 들어 Node는 `SIGUSR1`을 받으면 디버거를 연다. 감시 프로세스를 장악해 종료를 막으면 뒤 문서가 보인다. 기각 |
| (바) 작업마다 새 컨테이너 | worker에 Docker 소켓(호스트 root에 해당)이 필요하다. 기각 |
| (사) 변환을 없애고 교사가 PDF로 올리기 | 문제는 없어지지만 기획의 docx·xlsx 화면 보기가 빠진다. 기각 |
| (다) bubblewrap·Landlock | Docker 기본 seccomp는 `CAP_SYS_ADMIN` 없이는 새 사용자 네임스페이스를 거절해 bubblewrap은 설정을 풀어야 한다. Landlock은 허용되지만 전용 도우미가 필요하고 범위가 호스트 커널에 달렸다. 기각 |
| (라) 학생 첨부 볼륨 분리 | worker는 고아 첨부 정리(ADR 0022)에 `entry/`가 필요하고, (나)의 변환기에는 파일 볼륨이 없다. 하지 않는다 |

## 결정
### 구성
새 서비스 `converter`(`converter/Dockerfile`: LibreOffice·글꼴·node, npm 의존성 없음)를 두고 worker 이미지에서 LibreOffice를 뺀다.
- `network_mode: none`, `read_only: true`, `tmpfs: /tmp:size=512m`, `cap_drop: [ALL]`, `security_opt: [no-new-privileges:true]`(직접 `setuid` 호출은 막지 않는다), `pids_limit`, `restart: unless-stopped`.
- 환경은 `TZ`, 볼륨은 `exchange` 하나. 파일 볼륨과 비밀값이 없다.
- **감시 프로세스**(node, root, PID 1)가 작업을 받고 soffice를 uid 1003으로 띄운다. capability는 `SETUID`·`SETGID`·`KILL`·`DAC_OVERRIDE`뿐이다(`CHOWN`·`FOWNER` 없음).

### 작업 한 건에 컨테이너 수명 하나
1. 감시 프로세스는 0.5~1초 간격으로 `exchange`를 확인해 작업 하나를 받고 `accepted`를 남긴다.
2. tmpfs의 작업 폴더와 하위 폴더(`out`·`profile`·`home`·`tmp`)를 `0777`로 만들고(`CHOWN`이 없어 소유자를 넘기지 않는다. 잠금 설정 파일은 `0666`) 입력 하나를 복사해 1003으로 soffice를 실행한다. 인자·환경 허용 목록·잠금 설정·시간 초과는 `worker/src/soffice.ts`를 쓴다.
3. 끝나거나 120초를 넘으면 `kill(-1, SIGKILL)`로 남은 프로세스를 죽인 **뒤에** 결과를 읽는다(감시 프로세스 자신은 대상이 아니다).
4. `out/input.pdf`가 일반 파일(링크를 따라가지 않고, `out`도 실제 디렉터리)이고 200MiB 이하일 때만 작업 폴더에 임시 이름으로 복사한 뒤 rename한다. 이어서 결과 파일(성공·시간 초과·오류와 stderr 끝부분)도 같은 방식으로 쓴다.
5. **종료한다.** 정리 코드를 두지 않는다. Docker가 다시 띄우면 프로세스·`/tmp`·`/dev/shm`·IPC 객체가 새것이다. 지우는 방식은 soffice가 sticky 하위 폴더를 만들면 `FOWNER` 없이 지울 수 없고 IPC 객체도 남는다.
6. Docker는 10초를 못 채우고 끝난 컨테이너의 재시작 간격을 두 배씩(100ms부터 최대 1분) 늘린다. 그래서 가동 10초를 채운 뒤 종료한다.

### 교환 폴더
`exchange` 루트는 `1001:1001` `0700`이라 1003은 들어갈 수 없다(두 이미지가 같은 소유자·권한으로 만든다). worker가 `<uuid>/`를 만들어 `input.docx|xlsx`를 임시 이름에 쓰고 rename으로 넘긴다(원본 이름·DB id는 주지 않는다). 감시 프로세스는 하위 폴더를 만들지 않고 `<uuid>/` 바로 아래에 `0644`로 써서 1001이 읽고 지울 수 있게 한다.

worker는 결과를 믿지 않는다. 링크를 따라가지 않고 열어 일반 파일·크기·`%PDF-`를 확인하고 `FILES_DIR/.tmp`로 복사해 확정한다(다른 볼륨이라 rename은 안 된다). 작업 폴더는 `finally`에서 지우고 시작할 때 `exchange`를 비운다. 동시 변환은 1건이다. 늘리려면 이 ADR을 고친다.

### 실패 규칙
접수 대기 60초 + 결과 대기 150초(변환 120초 + 여유 30초) = 210초로 큐 만료 300초(`convert-queue.ts`)보다 짧다.
| 상황 | 처리 |
|---|---|
| 60초 안에 `accepted`가 없음 | worker가 로그 한 줄(`변환기가 응답하지 않습니다`)을 남기고 예외. blob은 `queued`로 남아 재시도·재등록된다 |
| `accepted` 뒤 150초 안에 결과가 없음 | `failed` |
| 접수 뒤 converter만 죽거나 다시 만들어짐(메모리 초과 등, worker는 대기 중) | 다음 시작 때 `accepted`만 있고 결과가 없는 작업에 "중단됨"을 남긴다. worker는 `failed`로 끝낸다(다시 시도하면 메모리를 터뜨리는 문서가 되풀이된다) |
| worker만 재시작해 작업 폴더가 사라짐 | converter는 soffice를 죽이고 조용히 버린 뒤 종료한다 |
| converter가 24시간 넘게 꺼짐 | `failStaleQueued`가 `failed`로 바꾼다. 재변환 경로는 없어 다시 올린다 |

### 메모리
tmpfs 사용량은 컨테이너 메모리 상한에 들어간다.
- `mem_limit: 1536m`, `memswap_limit: 2g`(스왑은 512MiB까지. 지정하지 않으면 1536MiB까지 써서 서버 스왑 2GB의 대부분을 한 문서가 가져갈 수 있다).
- `/tmp`의 하한은 입력 50MiB + 출력 200MiB + 프로필·LibreOffice 임시 파일이다. 512MiB로 둔다. 가득 차도 soffice와 감시 프로세스에 1GiB가 남는다(`/dev/shm` 기본 64MiB 포함).
- 상한 합은 2GiB(converter 1536m + worker 512m)이고, app·db·caddy의 측정 최대 합계는 약 340MB다(deploy-checklist 12절).
- worker의 `mem_limit`은 512m로 낮춘다.
- CI 실측(amd64 러너, 잡음 그림으로 만든 44MiB docx): 11초에 `ready`(pdf 12MiB), converter `memory.peak` 266MiB(tmpfs·shm 56MiB, 스왑 0), worker 최대 275MiB. 위 상한을 그대로 둔다. 쪽이 많은 문서·큰 xlsx는 재지 않았다.

### 개발과 운영
`Converter` 인터페이스는 그대로다. `CONVERTER_DIR`이 있으면 교환 폴더, 없으면 `soffice`를 직접 실행한다(맥 개발·단위 시험, 격리 없음). 운영 이미지의 worker는 `CONVERTER_DIR`이 없으면 시작을 거부한다. 변환 대상(docx·xlsx)은 그대로다.

### 고정하는 것과 조정하는 것
고정: 파일 볼륨·네트워크·비밀값 없음, uid 분리, 작업 한 건에 컨테이너 수명 하나. CI 결과로 조정: 60초·150초, 확인 간격, 메모리·tmpfs·`pids_limit`. capability를 늘려야 하면 이 ADR을 고친다.

## 막히는 것과 남는 것 (뚫린 soffice 기준)
| 대상 | 지금 | 이 결정 뒤 |
|---|---|---|
| 학생 사진·교사 자료 읽기·쓰기 | 가능 | **막힘**(지금 변환 중인 문서의 복사본만) |
| worker 환경변수·`environ`, DB 접속 | 가능 | **막힘** |
| 외부 네트워크·호스트 서비스 | 외부만 막힘 | **둘 다 막힘** |
| 다른 작업의 파일·프로세스 | 가능 | **막힘**(작업마다 컨테이너를 새로 시작) |
| 프로세스 신호 | worker에 가능 | **자기 작업만** |

남는 것: 그 문서의 변환본을 원하는 내용으로 만들 수 있다(학생 화면의 PDF.js가 연다). 커널·컨테이너 런타임 취약점, 감시 프로세스(root)의 버그, 상한 안의 자원 소모. worker(node) 자체가 뚫리는 경우는 범위 밖이다.

## 운영에 달라지는 것
- 상시 서비스가 4개에서 5개가 된다. 첫 배포·업데이트 명령은 같다. 기존 `files`·`pgdata`는 바꾸지 않고 `exchange`는 백업하지 않는다. DB 스키마·API 변화 없음.
- converter는 변환할 때마다 종료하고 다시 뜬다(정상).
- 문서 하나가 보이기까지 확인 간격만큼 최대 2초쯤 늘어난다. 잇따라 올리면 다음 문서는 이전 컨테이너의 10초가 차기를 기다려 한 건에 최대 10초 남짓이 걸린다(CI에서 연이은 작은 문서는 2.5초, 5.4초. 재시작 자체는 0.1초 미만).
- 변환 중에 converter만 다시 만들면 그 문서는 `failed`가 된다. 평소 순서(worker를 먼저 멈춤)로 배포하면 몇 분 뒤(큐 만료 5분) 다시 변환된다.
- 되돌릴 때는 `docker compose up -d --build --remove-orphans`(converter 컨테이너가 남지 않게). 업데이트를 어디까지 했는지에 따른 전체 절차는 배포 점검표 8절을 따른다.
- 이미지는 3개(+ migrate). CI(amd64)에서 worker 1.13GB, converter 765MB다. 대기 중 메모리는 worker 130MiB, converter 29MiB다.
- 구현 PR에서 고칠 문서: ADR 0018 3절, ARCHITECTURE 1절, deploy-checklist(0절의 "`Restarting`이 없다"에서 converter 예외, 6절에 converter 확인·꺼짐 항목, 12절 자원).

## 시험 계획 (구현 PR)
CI `soffice` 작업에서 compose로 운영 이미지의 converter·worker·db를 띄운다. 시험용 override가 `/usr/local/bin/soffice`에 탐침 스크립트를 붙인다(운영 코드에 시험 스위치 없음).
- 탐침이 실패: 학생 첨부 읽기·쓰기, `/exchange` 읽기, environ에서 `DATABASE_URL` 찾기, db·외부 접속, 감시 프로세스에 신호, 루트 파일 시스템 쓰기. 대조로 worker에서는 파일이 읽힌다.
- 다음 작업: 탐침이 프로세스·`/tmp`·`/dev/shm` 파일·IPC 객체를 남기고 재시작 뒤 모두 없는지, 지울 수 없게 만든 파일과 가득 찬 `/tmp` 뒤의 작업이 성공하는지.
- 중단: 변환 중 converter 강제 종료(`failed`, 다음 작업 성공), 변환 중 worker 재시작(결국 `ready`), converter 정지(`queued` 유지와 로그).
- 결과: 링크·FIFO·너무 큰 출력·pdf 아닌 출력은 `failed`. docx·xlsx는 `ready`, 시간 초과는 `failed`.
- 상한 크기 문서의 `memory.peak`, tmpfs 사용량, 잇단 작업의 재시작 간격.
- 단위 시험: 교환 규칙(가짜 soffice), compose 정적 검사.

## 확인한 것과 못 한 것
확인(코드·공식 문서): 이 결정 전의 uid·볼륨·환경·네트워크, 큐 만료·시간 제한·크기 상한. internal 네트워크의 게이트웨이 접근, 재시작 간격과 10초 규칙, tmpfs가 컨테이너 정지 때 사라지고 메모리 상한에 들어감, `memswap`을 지정하지 않으면 상한만큼 스왑 사용, 마지막 프로세스가 끝나면 IPC 객체 소멸, `no-new-privileges`와 `setuid` 호출, sticky 폴더 삭제 조건(`CAP_FOWNER`), seccomp 기본 프로필.

확인(구현 CI, `tests/container`): 이 제한과 `network_mode: none`에서 docx·xlsx 변환. soffice 자리의 대역은 uid 1003·capability 0이고 학생 첨부(경로 없음)·`/exchange`·environ·db·외부·감시 프로세스 신호·루트 파일 시스템 쓰기에 모두 실패했다(같은 대역이 worker에서는 첨부를 읽고 db에 붙는다). 프로세스·`/tmp`·`/dev/shm`·SysV IPC를 남기고 지울 수 없는 파일과 512MiB를 채운 뒤에도 다음 작업은 빈 상태에서 성공했다. 변환 중 converter 강제 종료는 `failed`, worker 재시작과 converter 정지는 다시 시도해 `ready`. 새 `exchange` 볼륨의 소유자도 맞게 만들어졌다. worker 재시작 시험은 큐 만료를 거치지 않고 작업을 재시도 상태로 바꿨다(만료 감지는 DB 시험이 확인한다).

못 함: 이 결정 전 구성에서 soffice가 worker의 environ을 읽는 것(Linux 권한 규칙에서 추론), 실제 서버(2vCPU·4GB)의 값, 실행 중인 서버를 이 버전으로 올리는 것과 되돌리기, POSIX mqueue 잔존(SysV만 확인).

## 참고 문서
- Docker: [재시작 정책](https://docs.docker.com/reference/cli/docker/container/run/) · [internal 네트워크](https://docs.docker.com/reference/cli/docker/network/create/) · [tmpfs](https://docs.docker.com/engine/storage/tmpfs/) · [메모리 상한](https://docs.docker.com/engine/containers/resource_constraints/) · [seccomp 기본 프로필](https://raw.githubusercontent.com/moby/profiles/main/seccomp/default.json)
- Linux·Node: [no_new_privs](https://docs.kernel.org/userspace-api/no_new_privs.html) · [unlink(2)](https://man7.org/linux/man-pages/man2/unlink.2.html) · [ipc_namespaces(7)](https://man7.org/linux/man-pages/man7/ipc_namespaces.7.html) · [pid_namespaces(7)](https://man7.org/linux/man-pages/man7/pid_namespaces.7.html) · [Node 신호](https://nodejs.org/api/process.html#signal-events)
