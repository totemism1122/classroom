#!/usr/bin/env bash
# CI 전용: Playwright 브라우저와 그 OS 패키지를 설치한다. 인자는 브라우저 이름이다.
# 정상이면 1~3분인데 apt 미러가 느려 25분 넘게 끝나지 않은 적이 있다. 시도마다 6분에서 끊고 한 번만 다시 한다(받아 둔 deb는 다시 받지 않는다).
set -euo pipefail

install() { timeout --kill-after=30s 6m pnpm exec playwright install --with-deps "$@"; }

install "$@" && exit 0
echo "::warning::브라우저 설치가 실패했거나 6분을 넘겨 한 번 다시 설치합니다."
# sudo로 띄운 apt·dpkg는 timeout의 신호를 받지 않아 남아서 잠금을 쥔다.
sudo pkill -KILL -x 'apt-get|dpkg' || true
# 죽인 직후에는 잠금이 잠깐 남을 수 있다.
for try in 1 2 3; do
  sudo dpkg --configure -a && break
  [ "$try" = 3 ] && exit 1
  sleep 5
done
install "$@"
