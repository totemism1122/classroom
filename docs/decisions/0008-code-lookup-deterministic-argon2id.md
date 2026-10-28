# 0008 학생 코드는 결정적 Argon2id로 해시해 색인 조회 (2026-10-28)
결정: `code_hash = Argon2id(code, 고정 salt, secret = CODE_PEPPER)`. 같은 코드는 항상 같은 해시가 나오므로 `students.code_hash`에 unique 색인을 걸고, 로그인은 해시 1회 계산 + 색인 조회로 끝낸다. 발급 시 해시가 겹치면 코드를 다시 뽑는다. CODE_PEPPER는 .env에만.
이유: 학생 첫 화면은 코드 입력란 하나(기획서 탭 2)라 코드만으로 학생을 찾아야 한다. 학생마다 salt를 다르게 하면 로그인마다 전원(수백 명)의 Argon2id를 대조해야 해 느리고 DoS 표적이 된다. 학생별 salt는 사람이 고른 비밀번호의 사전·레인보 테이블 공격을 막으려는 것인데, 코드는 CSPRNG 8자(31^8 ≈ 8.5×10^11)라 그 이득이 작다. pepper가 있으면 DB만 유출돼서는 대조할 수 없다. 절대 규칙 5(DB에는 Argon2id 해시만)를 그대로 지킨다.
결과: CODE_PEPPER를 바꾸면 전 학생 재발급. 교사 비밀번호는 표준 방식(해시마다 salt) 유지. 기획서의 "이후 화면에서는 코드 뒷 4자리만 보임"은 하지 않는다. 4자를 저장하면 남은 탐색 공간이 31^4 ≈ 92만으로 줄어 해시가 유출됐을 때 바로 풀리기 때문이다. 명단 화면에는 코드 대신 발급 일시를 보여준다.
매개변수(바꾸면 전 학생 재발급): salt `classroom:student-code:v1`, memoryCost 19456 KiB, timeCost 2, parallelism 1, 출력 32바이트(`src/modules/auth/code.ts`).
