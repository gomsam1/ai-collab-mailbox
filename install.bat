@echo off
chcp 65001 >nul
setlocal
title AI 협업 우편함 시스템 - 설치

rem AI 협업 우편함 시스템 - Windows 설치 실행 파일
rem 사용법: install.bat 더블클릭  또는  install.bat --dry-run

cd /d "%~dp0"

echo.
echo ==========================================================
echo  AI 협업 우편함 시스템 - 설치를 시작합니다 (Windows)
echo ==========================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [!] Node.js 가 설치되어 있지 않습니다.
  echo     이 우편함은 Node.js 20 이상이 필요합니다.
  echo.
  echo     지금 하실 일:
  echo       1^) https://nodejs.org/ko 에 접속해 LTS 버전을 내려받아 설치하세요.
  echo       2^) 설치가 끝나면 이 창을 닫고 install.bat 을 다시 더블클릭하세요.
  echo       3^) 설치 중 "Windows의 PC 보호" 창이 뜨면 "추가 정보" ^> "실행"을 누르세요.
  echo.
  pause
  exit /b 1
)

for /f "delims=" %%v in ('node -v') do set NODEVER=%%v
echo Node.js 버전: %NODEVER%

echo.
echo [안내] 폴더 경로에 한글이 있어도 동작합니다. 이 창은 설치가 끝날 때까지 닫지 마세요.
echo.

node install.mjs %*
set STATUS=%ERRORLEVEL%

echo.
if "%STATUS%"=="0" (
  echo 설치 스크립트가 끝났습니다. 결과는 INSTALL_REPORT.txt 에 있습니다.
) else (
  echo 설치가 중간에 멈췄습니다 ^(종료 코드 %STATUS%^).
  echo 위에 나온 "무엇이 문제인가요 / 지금 이렇게 하세요" 를 따라 고친 뒤 다시 실행하세요.
)

echo.
pause
exit /b %STATUS%
