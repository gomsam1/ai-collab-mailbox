#!/usr/bin/env sh
# AI 협업 우편함 시스템 — Mac/Linux 설치 실행 파일
# 사용법:  ./install.sh          (또는  bash install.sh)
#          ./install.sh --dry-run

cd "$(dirname "$0")" || exit 1

printf '\n'
printf '==========================================================\n'
printf ' AI 협업 우편함 시스템 — 설치를 시작합니다 (Mac/Linux)\n'
printf '==========================================================\n'

if ! command -v node >/dev/null 2>&1; then
  printf '\n[!] Node.js 가 설치되어 있지 않습니다.\n'
  printf '    이 우편함은 Node.js 20 이상이 필요합니다.\n\n'
  printf '    지금 하실 일:\n'
  printf '      1) https://nodejs.org/ko 에 접속해 LTS 버전을 내려받아 설치하세요.\n'
  printf '      2) 설치가 끝나면 이 창을 닫고 다시 ./install.sh 를 실행하세요.\n'
  printf '      3) Homebrew 를 쓰신다면: brew install node\n\n'
  exit 1
fi

printf 'Node.js 버전: %s\n' "$(node -v)"

# 실행 권한이 없어 ./install.sh 가 안 될 때를 위한 안내
if [ ! -x "$0" ]; then
  printf '[안내] 실행 권한이 없으면: chmod +x install.sh\n'
fi

node install.mjs "$@"
status=$?

printf '\n'
if [ "$status" -eq 0 ]; then
  printf '설치 스크립트가 끝났습니다. 결과는 INSTALL_REPORT.txt 에 있습니다.\n'
else
  printf '설치가 중간에 멈췄습니다(종료 코드 %s).\n' "$status"
  printf '위에 나온 "무엇이 문제인가요 / 지금 이렇게 하세요" 를 따라 고친 뒤 다시 실행하세요.\n'
fi
exit "$status"
